import path from 'node:path';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { paths, prepare, readJson, writeJson, resolveCli, start, acquireServiceLease, processIdentity } from './runtime.mjs';
import { startRelay } from './relay.mjs';
import { startOwner, secret, lanInviteToken } from './host.mjs';
import { startDesktopBridge } from './desktop-bridge.mjs';
import { startTunnel, tunnelExitedError, validateTunnelOptions } from './tunnel.mjs';
import { checkHealth } from './network.mjs';
import { attachDesktopCompatible as attachDesktop } from './desktop-connect.mjs';
import { createHostHub } from './host-hub.mjs';
import { createClaudeCodeProvider } from './claude-code-provider.mjs';
import { createCodexProvider } from './codex-provider.mjs';
import { withHostProviders, hostSources } from './host-sources.mjs';
import { createThreadCatalog } from './thread-catalog.mjs';
import { PublicHealth, waitForPublicHealth } from './public-health.mjs';
import { openShareHistory } from './share-history.mjs';
import { openGuestPermissions } from './guest-permissions.mjs';
import { openManagerSettings } from './manager-settings.mjs';
import { openMessageAuthorHistory } from './message-author-history.mjs';
import { openLanSettings, normalizeLanSettings } from './lan-settings.mjs';
import { lanInterfaces, selectLanAddress } from './lan-network.mjs';
import { publishLanBonjour } from './lan-bonjour.mjs';
import { ensurePrivateDirectory } from './platform.mjs';
import { InviteRecovery } from './invite-recovery.mjs';
import { clearRecoveryStore } from './recovery-store.mjs';
import { openDiagnostics } from './diagnostics.mjs';
import { pluginFailure } from './plugin-diagnostics.mjs';
import { appInfo } from './app-info.mjs';
import { execFile } from 'node:child_process';

function revealDiagnosticFile(file) {
  const command = process.platform === 'darwin' ? ['/usr/bin/open', ['-R', file]]
    : process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe'), [`/select,${file}`]] : null;
  if (!command) return Promise.resolve(false);
  return new Promise(resolve => execFile(command[0], command[1], { timeout: 5000, windowsHide: true }, error => resolve(!error)));
}

export async function runtimePaths(resourceRoot, runtimeDir) {
  if (!runtimeDir) return paths(resourceRoot);
  if (!path.isAbsolute(runtimeDir) || path.basename(runtimeDir) !== '.coop') throw new Error('Runtime directory must be an absolute .coop directory');
  const canonical = await fs.realpath(runtimeDir).catch(error => { if (error.code !== 'ENOENT') throw error; return path.resolve(runtimeDir); });
  if (path.basename(canonical) !== '.coop') throw new Error('Runtime alias must resolve to a .coop directory');
  for (const name of ['home', 'desktop-profile', 'home/auth.json', 'home/config.toml', 'home/state_5.sqlite', 'home/sessions', 'home/archived_sessions']) {
    const stat = await fs.lstat(path.join(canonical, name)).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (stat?.isSymbolicLink()) throw new Error('Runtime authentication, history and profile must not be symlinked to another home');
  }
  let p = paths(path.dirname(canonical), { runtimeDir: canonical, shortSocket: true });
  const state = await readJson(p.stateFile);
  if (typeof state?.codexHome === 'string') {
    const recordedRuntime = path.dirname(state.codexHome);
    if (await fs.realpath(recordedRuntime).catch(() => null) === canonical) p = paths(path.dirname(recordedRuntime), { runtimeDir: recordedRuntime, shortSocket: true });
  }
  // Preserve the exact socket convention of an explicitly selected existing home.
  if (state?.codexHome === p.codexHome && [p.socketPath, path.join(p.codexHome, 'app-server-control/app-server-control.sock')].includes(state.socketPath)) p.socketPath = state.socketPath;
  return p;
}

export class SharingService extends EventEmitter {
  constructor(options, dependencies = {}) {
    super(); this.options = options; this.dependencies = { startRelay, startOwner, startDesktopBridge, startTunnel, checkHealth, start, attachDesktop, createHostHub, startClaudeCodeProvider: options => createClaudeCodeProvider(options).start(), startCodexProvider: options => createCodexProvider(options).start(), lanInterfaces, selectLanAddress, publishLanBonjour, revealDiagnosticFile, ...dependencies };
    this.abort = new AbortController(); this.cleanup = []; this.closed = false; this.status = { phase: 'starting', rooms: 0, pending: 0, public: false };
    this.connection = { state: 'not-started' };
    this.pluginChecks = new Map();
    this.pluginStatuses = new Map();
    this.networkMode = { intranetOnly: false, lanAddress: null };
    this.networkConfigurable = options.mode === 'host' && options.attach === true && !options.relayUrl && !options.tunnelTokenFile && !options.origin && (!options.bind || options.bind === '127.0.0.1');
    // The broker never runs independently of this owner and its own relay.
    this.recovery = options.mode !== 'relay' && !options.relayUrl ? new InviteRecovery() : undefined;
    if (this.recovery) {
      this.recovery.on('persistence-error', () => {
        this.persistenceFailed = true;
        this.pauseSharing();
        void this.closeNetwork({ preserveRecovery: true }).catch(() => {});
        this.setConnection({ state: 'unavailable', message: '恢复记录无法安全保存，共享已暂停。请检查运行目录权限。' });
      });
      this.cleanup.push(() => this.recovery.close({ preserve: this.preserveLanRecovery() }));
    }
  }
  preserveLanRecovery() { return this.options.persistentLan === true && this.networkMode.intranetOnly && !this.persistenceFailed; }
  async setBackgroundEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('后台运行设置无效');
    // OFF can arrive through the control socket before initialization finishes.
    // Wait until the sharing lease is held before touching its checkpoint.
    if (!this.starting) throw new Error('共享服务尚未就绪');
    await this.starting;
    if (this.closed) throw new Error('共享服务已关闭');
    if (enabled && this.persistenceFailed) throw new Error('恢复记录不可用，请检查运行目录');
    this.options.persistentLan = enabled;
    if (!enabled) {
      try {
        this.recovery?.disablePersistence();
        // A missing LAN interface can keep the old store unopened. Explicit
        // OFF must revoke that dormant snapshot too, before a later ON.
        clearRecoveryStore(path.join(this.p.runtimeDir, 'lan-invite-recovery.json'));
      } catch (error) {
        // Keep a failed erasure from being undone by ON in this same process.
        // The daemon has already saved enabled=false before calling us.
        this.persistenceFailed = true;
        throw error;
      }
    }
    if (this.networkMode.intranetOnly && this.inviteOrigin) {
      if (enabled) await this.enableLanRecovery(this.inviteOrigin);
      for (const room of this.owner?.rooms?.values() ?? []) if (!room.closed && room.intranetOnly && !room.expired()) {
        this.recovery?.registerRoom({ roomId: room.roomId, inviteToken: room.inviteToken, threadId: room.threadId,
          admissionScope: room.admissionScope, title: room.thread?.snapshot?.title ?? '共享会话', ownerName: room.ownerName, requireApproval: room.requiresMessageApproval(),
          desktopUploads: room.desktopUploadsAllowed,
          inviteLifetime: room.inviteLifetime, inviteExpiresAt: room.inviteExpiresAt, intranetOnly: true,
          origin: room.inviteOrigin, state: room.state, expiresAt: room.expiresAt });
        room.checkpointMembers();
      }
    }
  }
  async enableLanRecovery(origin) {
    if (this.persistenceFailed) throw new Error('恢复记录不可用，请检查运行目录');
    if (this.preserveLanRecovery()) await this.recovery?.enablePersistence(path.join(this.p.runtimeDir, 'lan-invite-recovery.json'), { origin });
  }
  async finishLanAddressMove() {
    const previous = this.lanSettings.previousAddress();
    if (!previous) return;
    const network = this.lanSettings.get(), port = this.lanSettings.getPort();
    const previousOrigin = `http://${previous}:${port}`, origin = `http://${network.lanAddress}:${port}`;
    const inviteForRoom = roomId => lanInviteToken(this.registrationSecret, roomId);
    if (this.preserveLanRecovery()) {
      await this.recovery.enablePersistence(path.join(this.p.runtimeDir, 'lan-invite-recovery.json'), { origin, previousOrigin, inviteForRoom });
    } else {
      this.recovery.moveLanRooms(previousOrigin, origin, inviteForRoom);
    }
    // Clear the durable intent only after the new checkpoint exists. If either
    // process or disk fails between writes the same move can finish on restart.
    await this.lanSettings.set(network);
  }
  setConnection(connection) {
    this.connection = connection;
    this.diagnostics?.record({ event: 'connection-state', state: connection.state, failures: connection.failures });
    this.owner?.setConnection?.(connection);
    this.update({ connection });
  }
  update(patch) { this.status = { ...this.status, ...patch }; this.emit('status', this.status); }
  start() {
    return this.starting ??= this.initialize().catch(async error => {
      this.diagnostics?.record({ event: 'service-lifecycle', phase: 'failed', code: error.code });
      try { await this.dispose({ strict: true }); }
      catch (cleanupError) { this.startupCleanupError = cleanupError; }
      throw error;
    });
  }
  async initialize() {
    const o = this.options;
    this.networkConfigurable = o.mode === 'host' && o.attach === true && !o.relayUrl && !o.tunnelTokenFile && !o.origin && (!o.bind || o.bind === '127.0.0.1');
    if (o.attach && o.mode !== 'host') throw new Error('--attach requires host mode');
    if (o.intranetOnly && (o.mode !== 'host' || o.attach !== true)) throw new Error('--intranet-only requires host --attach');
    if (o.intranetOnly !== undefined && typeof o.intranetOnly !== 'boolean') throw new Error('--intranet-only must be boolean');
    if (o.intranetOnly && (!this.networkConfigurable || o.publicMode)) throw new Error('--intranet-only cannot be combined with --public, --relay, --origin, --bind or named tunnel options');
    if (o.lanAddress !== undefined && !o.intranetOnly) throw new Error('--lan-address requires --intranet-only');
    validateTunnelOptions({ tokenFile: o.tunnelTokenFile, origin: o.origin });
    if (o.tunnelTokenFile && (o.relayUrl || (!o.publicMode && !o.lazyPublic))) throw new Error('Named tunnel requires --public and cannot be combined with --relay');
    this.p = await runtimePaths(o.resourceRoot, o.runtimeDir);
    // Read only this helper's network preference before preparing any isolated
    // home. A persisted LAN restriction cannot create a second Codex runtime.
    await ensurePrivateDirectory(this.p.runtimeDir);
    this.cleanup.push(await acquireServiceLease(this.p, o.mode === 'relay' ? 'relay' : 'sharing', { runtimeOnly: true, recoverStale: o.recoverStaleLease === true }));
    this.diagnostics = await openDiagnostics({ runtimeDir: this.p.runtimeDir, appInfo: o.diagnosticsAppInfo ?? appInfo });
    this.diagnostics.record({ event: 'service-lifecycle', phase: 'starting' });
    this.cleanup.push(() => this.diagnostics.close());
    if (process.platform !== 'win32' && o.deferDesktop && o.persistentLan !== true) {
      // An OFF preference may have reached disk just before the previous
      // process died. Clear any preceding snapshot before this service can
      // accept a later explicit enable, under the sharing lease. Windows
      // managers do not load or write durable invitation checkpoints.
      clearRecoveryStore(path.join(this.p.runtimeDir, 'lan-invite-recovery.json'));
    }
    this.lanSettings = await openLanSettings(path.join(this.p.runtimeDir, 'lan-sharing.json'));
    this.cleanup.push(() => this.lanSettings.flush());
    const persistedNetwork = this.lanSettings.get();
    if (persistedNetwork.intranetOnly && (o.mode !== 'host' || o.attach !== true)) throw new Error('Saved LAN-only sharing requires host --attach');
    this.networkMode = this.networkConfigurable ? persistedNetwork : { intranetOnly: false, lanAddress: null };
    if (o.intranetOnly !== undefined) this.networkMode = normalizeLanSettings({ intranetOnly: o.intranetOnly, lanAddress: o.intranetOnly ? o.lanAddress ?? null : null });
    if (this.networkMode.intranetOnly && (o.mode !== 'host' || o.attach !== true)) throw new Error('Saved LAN-only sharing requires host --attach');
    if (!o.attach) await prepare(this.p);
    this.cleanup.push(() => this.closeNetwork({ preserveRecovery: this.preserveLanRecovery() }));
    this.abort.signal.throwIfAborted();
    // Probe the existing Desktop before opening a relay or creating any runtime.
    if (o.attach) {
      const parameters = { endpoint: o.ipcPath, catalog: createThreadCatalog({ indexPath: o.indexPath }),
        runtimeDir: this.p.runtimeDir, resourceRoot: o.resourceRoot, appPath: o.appPath, signal: this.abort.signal,
        onDiagnostic: event => this.diagnostics.record(event),
        ...(o.openDesktopUrl ? { openUrl: o.openDesktopUrl } : {}),
        ...(o.openThread ? { openThread: o.openThread } : {}) };
      const observeDesktop = value => {
        let lastConnection;
        const notify = () => {
          const desktop = value.desktopInfo;
          const state = desktop?.state ?? (desktop?.connected === true ? 'connected' : 'unavailable');
          const signature = `${state}:${desktop?.connected}:${desktop?.transport}`;
          if (signature !== lastConnection) {
            lastConnection = signature;
            this.diagnostics.record({ event: 'connection-state', state, connected: desktop?.connected, transport: desktop?.transport });
          }
          if (!this.closed) this.owner?.notifyDesktopChanged?.();
        };
        const diagnostic = event => this.diagnostics.record(event);
        if (typeof value.on === 'function' && typeof value.off === 'function') {
          for (const event of ['connected', 'disconnected', 'closed', 'state-changed']) value.on(event, notify);
          value.on('diagnostic', diagnostic);
        }
        notify();
        return () => {
          for (const event of ['connected', 'disconnected', 'closed', 'state-changed']) value.off?.(event, notify);
          value.off?.('diagnostic', diagnostic);
        };
      };
      if (o.deferDesktop) {
        // The recovery page contains no conversation content. It can remain
        // reachable while Desktop is closed. Resume only previously selected
        // rooms from the local checkpoint once their owner is reachable.
        let attachment, attaching, reconnecting, closing, unobserve, stopped = false;
        const attach = async () => {
          const value = await this.dependencies.attachDesktop(parameters);
          if (stopped) { await value.close(); throw new Error('共享服务已关闭'); }
          attachment = value;
          unobserve = observeDesktop(value);
          return value;
        };
        const verify = async () => {
          if (attachment.checkConnection) {
            await attachment.checkConnection();
            return attachment;
          }
          let current = false;
          try {
            current = await attachment.isCurrent();
            if (current) return attachment;
          } finally {
            if (!current) {
              const stale = attachment;
              attachment = null;
              unobserve();
              await stale.close();
              this.owner?.notifyDesktopChanged?.();
            }
          }
          if (stopped) throw new Error('共享服务已关闭');
          return attach();
        };
        const get = (verifyInstallation = false) => {
          if (stopped) return Promise.reject(new Error('共享服务已关闭'));
          if (attaching) return attaching;
          // A local catalog read does not need to wait for an interactive
          // plugin update. That update already owns the connection check.
          if (attachment && (reconnecting || !(verifyInstallation && (attachment.checkConnection || attachment.isCurrent)))) return Promise.resolve(attachment);
          return attaching = (attachment ? verify() : attach()).finally(() => { attaching = null; });
        };
        this.attachment = {
          rpcFactory: async (...args) => (await get()).rpcFactory(...args),
          listThreads: async (options, verifyInstallation) => (await get(verifyInstallation)).listThreads(options),
          selectThread: async (...args) => (await get()).selectThread(...args),
          reconnect: () => reconnecting ??= (async () => {
            if (stopped) throw new Error('共享服务已关闭');
            // The first successful get already establishes the connection.
            // Restarting it immediately would discard that fresh handshake.
            if (attaching || !attachment) {
              const value = await get();
              // Passive bridge setup can finish awaiting a user gesture. Carry
              // this explicit click through without restarting a healthy attach.
              if (value.checkConnection && value.desktopInfo?.connected !== true) await value.reconnect();
              return;
            }
            if (attachment.reconnect) {
              await attachment.reconnect();
            }
          })().finally(() => { reconnecting = null; }),
          get desktopInfo() {
            // A failed first connection has no attachment yet. Keep an honest
            // retry capability visible without guessing which transport won.
            return attachment ? attachment.desktopInfo ?? null
              : { transport: null, connected: false, canReconnect: !stopped };
          },
          close: () => {
            stopped = true;
            return closing ??= (async () => {
              // Both operations can still be using the attachment. Closing
              // waits for them without retrying either installation or input.
              await Promise.allSettled([attaching, reconnecting]);
              unobserve?.();
              await attachment?.close();
            })();
          },
        };
      } else { this.attachment = await this.dependencies.attachDesktop(parameters); this.cleanup.push(observeDesktop(this.attachment)); }
      this.cleanup.push(() => this.attachment.close());
      if (o.hostPlugins === true) {
        // Desktops other than Codex connect through host plugins (co2-host/1).
        // Opt-in, so tests and other entry points never open the hub.
        const hub = this.dependencies.createHostHub({ runtimeDir: this.p.runtimeDir });
        await hub.ready;
        this.hostHub = hub;
        this.cleanup.push(() => hub.close());
        this.cleanup.push(() => Promise.all(this.pluginChecks.values()));
        for (const event of ['provider-connected', 'provider-disconnected']) hub.on(event, () => { if (!this.closed) this.owner?.notifyDesktopChanged?.(); });
        // Claude Code sessions with the co2 plugin connect on their own. This
        // built-in provider also lists recent Desktop metadata before a
        // session starts. On Windows delivery still requires the session's
        // own plugin/token. All access goes through the host protocol.
        if (o.claudeCodeFallback !== false) {
          const claude = this.dependencies.startClaudeCodeProvider({ runtimeDirs: [this.p.runtimeDir] });
          this.cleanup.push(() => claude.stop());
        }
        // Codex is served by its host provider too. The provider wraps the
        // attached Desktop (bridge or IPC); Co² core reaches it only through
        // the protocol. Without a connected provider the old path remains.
        if (o.codexProvider !== false) {
          const desktop = this.attachment;
          const backend = { listThreads: desktop.listThreads, selectThread: desktop.selectThread, rpcFactory: desktop.rpcFactory };
          const codex = this.dependencies.startCodexProvider({ attachment: backend, runtimeDir: this.p.runtimeDir, runtimeDirs: [this.p.runtimeDir] });
          this.cleanup.push(() => codex.stop());
        }
        withHostProviders(this.attachment, hub);
      }
      if (o.threadId) await this.attachment.selectThread(o.threadId);
    }
    const credentialFile = o.registrationFile ?? path.join(this.p.runtimeDir, 'relay-registration.json');
    let saved = await readJson(credentialFile);
    if (!saved && o.registrationFile) throw new Error('Registration file not found');
    if (!saved) { saved = { registrationSecret: secret() }; await writeJson(credentialFile, saved); }
    this.registrationSecret = saved.registrationSecret;
    if (!/^[A-Za-z0-9_-]{43}$/.test(this.registrationSecret ?? '')) throw new Error('Invalid relay registration credential');
    if (this.networkConfigurable && this.networkMode.intranetOnly) await this.finishLanAddressMove();
    this.relayUrl = o.relayUrl;
    // A saved LAN address may disappear between launches. Keep management
    // available for repair, while refusing to share or open a public fallback.
    if (!o.lazyPublic && !this.networkMode.intranetOnly) await this.ensureRelay();
    this.abort.signal.throwIfAborted();
    if (o.mode === 'relay') {
      this.info = { pid: process.pid, mode: 'relay', relayUrl: this.relayUrl, credentialFile };
    } else {
      const cliPath = o.attach ? null : resolveCli(o.cliPath).cliPath; this.cliPath = cliPath;
      let socketPath = this.p.socketPath;
      if (o.mode === 'demo') {
        const { startDemo } = await import('./demo.mjs');
        this.demo = await startDemo(cliPath); this.cleanup.push(() => this.demo.close()); socketPath = this.demo.socketPath;
      } else if (!o.attach) await this.dependencies.start(this.p, cliPath);
      this.abort.signal.throwIfAborted();
      const onDiagnostic = event => this.diagnostics.record(event);
      this.history = await openShareHistory(path.join(this.p.runtimeDir, 'sharing-history.json'));
      this.cleanup.push(() => this.history.flush());
      this.authorHistory = await openMessageAuthorHistory(path.join(this.p.runtimeDir, 'message-authors.json'));
      this.cleanup.push(() => this.authorHistory.flush());
      this.permissions = await openGuestPermissions(path.join(this.p.runtimeDir, 'guest-permissions.json'));
      this.cleanup.push(() => this.permissions.save());
      this.managerSettings = await openManagerSettings(path.join(this.p.runtimeDir, 'manager-settings.json'), {
        defaultMessageApproval: { visitor: this.history.list().some(entry => entry.requireApproval), agent: true },
      });
      this.cleanup.push(() => this.managerSettings.flush());
      this.owner = await this.dependencies.startOwner({ socketPath, relayUrl: this.relayUrl,
        resolveVisitorHostname: this.dependencies.resolveVisitorHostname,
        runtimeDir: this.p.runtimeDir,
        ...(this.attachment ? { rpcFactory: this.attachment.rpcFactory,
          listThreads: (query, verifyInstallation) => {
            if (verifyInstallation) this.checkManagerPlugins();
            return this.attachment.listThreads(query, verifyInstallation);
          },
          getThreadSources: () => hostSources(this.hostHub, this.pluginStatuses),
          selectThread: (id, options) => this.attachment.selectThread(id, options), attached: true } : {}),
        ensureRelay: () => this.relayForShare(), registrationSecret: this.registrationSecret,
        getLocalRegistrationUrl: () => this.relay?.registrationUrl,
        getNetwork: () => this.getNetwork(), setNetwork: value => this.setNetwork(value),
        getInviteOrigin: () => this.inviteOrigin,
        history: this.history, recovery: this.recovery, authorHistory: this.authorHistory, managerSettings: this.managerSettings, permissions: this.permissions, connection: this.connection,
        checkConnection: () => this.checkConnection(), rebuildRelay: () => this.rebuildRelay(),
        reconnectDesktop: () => this.reconnectDesktop(), getDesktopConnection: () => this.attachment?.desktopInfo ?? null,
        collectDiagnostics: () => this.collectAndRevealDiagnostics(),
        ownerDir: path.join(o.resourceRoot, 'owner'), onDiagnostic, onState: state => this.update(state) });
      this.cleanup.push(() => this.owner.close({ preserveRecovery: this.preserveLanRecovery() }));
      this.abort.signal.throwIfAborted();
      if (o.mode === 'host' && !o.attach && o.desktop !== false) {
        this.desktop = await this.dependencies.startDesktopBridge({ socketPath, codexHome: this.p.codexHome, runtimeDir: this.p.runtimeDir, appPath: o.appPath });
        this.cleanup.push(() => this.desktop.close());
      }
      this.info = { pid: process.pid, mode: o.mode, relayUrl: this.relayUrl ?? null, ownerUrl: this.owner.url,
        threadId: this.demo?.threadId ?? null, desktopLauncher: this.desktop?.launcher ?? null,
        attached: Boolean(o.attach),
        model: o.attach ? 'Existing Desktop runtime; no new backend or login' : o.mode === 'demo' ? 'Local synthetic fixture; no real model calls' : 'A isolated Codex account',
        encryption: 'Conversation content is end-to-end encrypted between this host and guest browsers. Transport: HTTPS/WSS in public mode; LAN mode uses plain HTTP/WS. The relay still sees connection metadata.' };
    }
    this.abort.signal.throwIfAborted();
    const serviceFile = path.join(this.p.runtimeDir, `${o.mode}-service.json`);
    await writeJson(serviceFile, this.info);
    this.cleanup.push(() => fs.unlink(serviceFile).catch(error => { if (error.code !== 'ENOENT') throw error; }));
    this.update({ phase: 'ready' });
    this.diagnostics.record({ event: 'service-lifecycle', phase: 'ready' });
    if (this.networkConfigurable) {
      // The owner can inspect or stop a paused share even when its old IP
      // is no longer bindable. Loading metadata never attaches to Desktop.
      const selected = this.lanSettings.get(), port = this.lanSettings.getPort();
      if (this.preserveLanRecovery() && selected.lanAddress === this.networkMode.lanAddress && port) {
        try { await this.enableLanRecovery(`http://${selected.lanAddress}:${port}`); }
        catch { /* The broker's persistence-error handler disables access. */ }
      }
      // Keep checking the previously selected private address. Never choose a
      // replacement interface, public tunnel or a different port on failure.
      let restoring, nextRestore = 0;
      const retryLan = async () => {
        if (this.closed || !this.networkMode.intranetOnly || !this.networkMode.lanAddress || this.networkChanging
          || this.lanFailing || this.persistenceFailed) return;
        const savedPort = this.lanSettings.getPort();
        const origin = savedPort && `http://${this.networkMode.lanAddress}:${savedPort}`;
        if (!(o.deferDesktop && this.preserveLanRecovery()) && (!origin || !this.recovery?.restartRoomIds(origin).length)) return;
        if (!this.relay) {
          try { await this.ensureRelay(); } catch { return; }
        }
        if (this.inviteOrigin && !restoring && (origin !== this.lastRestoreOrigin || Date.now() >= nextRestore)) {
          this.lastRestoreOrigin = origin;
          restoring = this.owner?.restoreLanRooms?.(this.inviteOrigin)?.finally(() => {
            nextRestore = Date.now() + (o.lanRestoreIntervalMs ?? 30000);
            restoring = null;
          });
        }
      };
      await retryLan();
      const timer = setInterval(() => { void retryLan(); }, o.lanRetryIntervalMs ?? 5000);
      timer.unref(); this.cleanup.push(() => clearInterval(timer));
    }
    return this.info;
  }
  collectDiagnostics() {
    if (!this.diagnostics) return Promise.reject(Object.assign(new Error('日志收集暂不可用，请重试。'), { code: 'DIAGNOSTICS_EXPORT_FAILED' }));
    if (this.diagnosticCollection) return this.diagnosticCollection;
    const desktop = this.attachment?.desktopInfo;
    const rooms = [...this.owner?.rooms?.values() ?? []].filter(room => !room.closed);
    this.diagnosticCollection = this.diagnostics.collect({
      phase: this.status.phase, rooms: this.status.rooms, pending: this.status.pending,
      roomsOnline: rooms.filter(room => room.state === 'online').length,
      roomsOffline: rooms.filter(room => room.state === 'offline').length,
      connection: this.connection.state, transport: desktop?.transport,
      desktopState: desktop?.state,
      desktopConnected: desktop?.connected, intranetOnly: this.networkMode.intranetOnly,
    }).catch(error => {
      this.diagnostics.record({ event: 'operation-failure', operation: 'collect-diagnostics', code: error.code });
      throw error;
    }).finally(() => { this.diagnosticCollection = null; });
    return this.diagnosticCollection;
  }
  async collectAndRevealDiagnostics() {
    const file = await this.collectDiagnostics();
    const revealed = await Promise.resolve().then(() => this.dependencies.revealDiagnosticFile(file.path)).catch(() => false);
    if (!revealed) this.diagnostics.record({ event: 'diagnostics-reveal', code: 'DIAGNOSTICS_REVEAL_FAILED', phase: 'reveal' });
    return { fileName: file.fileName, eventCount: file.eventCount, revealed: revealed === true };
  }
  ensureRelay({ replacement = false } = {}) {
    if (this.closed) return Promise.reject(new Error('Sharing service is closed'));
    if (this.networkChanging) return Promise.reject(new Error('正在切换访问范围，请等待完成'));
    if (this.networkMode.intranetOnly && this.activeLanAddress) {
      try { this.dependencies.selectLanAddress(this.activeLanAddress); }
      catch (error) { return this.failLan(error).then(() => { throw error; }); }
    }
    if (this.rebuilding && !replacement) return this.rebuilding;
    return this.relayStarting ??= this.connectRelay().catch(async error => {
      this.relayStarting = null;
      if (this.networkMode.intranetOnly) await this.failLan(error);
      this.setConnection({ state: 'unavailable', message: error.code === 'EADDRINUSE'
        ? '原内网端口被占用，正在等待端口释放；旧邀请地址保持不变。'
        : error.message }); this.update({ phase: 'ready', public: false }); throw error;
    });
  }
  async relayForShare() {
    // The cached startup promise alone says nothing about current reachability.
    // A failed check must not revoke existing invitations or replace their URL.
    const monitor = this.monitor;
    if (monitor && this.tunnel && !this.rebuilding) {
      // Keep the room's current availability while showing this operation.
      this.owner?.setConnection?.({ ...this.connection, stage: 'recheck' });
      const ready = await monitor.readyForShare();
      if (!ready || monitor !== this.monitor || this.closed || this.connection.state !== 'online') {
        if (monitor === this.monitor && this.connection.reason && this.connection.message) throw new Error(this.connection.message);
        throw new Error('公网连接尚未就绪，请稍后重试');
      }
    }
    return this.ensureRelay();
  }
  getNetwork() {
    let interfaces = [];
    try { interfaces = this.dependencies.lanInterfaces(); } catch {}
    return { ...this.networkMode, interfaces, configurable: this.networkConfigurable,
      ...(this.networkMode.intranetOnly ? { guestOrigin: this.inviteOrigin ?? null, hostnameAvailable: this.hostnameAvailable === true,
        restartRecoverySupported: process.platform !== 'win32' } : {}) };
  }
  setNetwork(value) {
    if (this.closed) return Promise.reject(new Error('共享服务已关闭'));
    if (!this.networkConfigurable) return Promise.reject(new Error('当前启动参数管理分享地址，无法在此切换'));
    if (this.networkChanging || this.lanFailing || this.rebuilding || this.connection.state === 'connecting') return Promise.reject(new Error('正在处理网络连接，请等待完成'));
    const desired = normalizeLanSettings(value), previous = this.networkMode;
    const hasLanOrigin = previous.intranetOnly && previous.lanAddress && this.lanSettings.getPort();
    let selectionError;
    if (desired.intranetOnly) {
      try { desired.lanAddress = this.dependencies.selectLanAddress(desired.lanAddress ?? undefined); }
      catch (error) {
        if (hasLanOrigin) return Promise.reject(error);
        selectionError = error;
      }
      if (hasLanOrigin && desired.lanAddress !== previous.lanAddress && !value.lanAddress) return Promise.reject(new Error('请选择当前可用的内网地址。'));
    }
    return this.networkChanging = (async () => {
      // As soon as LAN is requested, failures must remain private. Only a
      // successfully persisted explicit switch can enable public sharing.
      if (desired.intranetOnly) {
        if (hasLanOrigin) {
          await this.finishLanAddressMove();
          if (desired.lanAddress === previous.lanAddress) return;
          this.pauseSharing();
          await this.closeNetwork({ preserveRecovery: true });
          await this.lanSettings.moveAddress(desired.lanAddress);
          this.networkMode = desired;
          await this.finishLanAddressMove();
          return this.startLanListener();
        }
        this.networkMode = desired;
      }
      await this.recovery?.disablePersistence?.();
      this.revokeAll();
      if (desired.intranetOnly) {
        // Persist the more restrictive mode first so a process exit or a
        // resource-close failure cannot restore public access on next launch.
        try { await this.lanSettings.set(desired); }
        catch (error) { await this.closeNetwork(); throw error; }
        await this.closeNetwork();
        if (selectionError) throw selectionError;
      } else {
        await this.closeNetwork();
        try { await this.lanSettings.set(desired); }
        catch (error) { this.networkMode = previous; throw error; }
      }
      this.networkMode = desired;
      if (desired.intranetOnly) return this.startLanListener();
      this.setConnection({ state: 'not-started' });
      this.update({ phase: 'ready', public: false });
    })().catch(error => {
      this.setConnection({ state: 'unavailable', message: error.message });
      this.update({ phase: 'ready', public: false }); throw error;
    }).finally(() => { this.networkChanging = null; });
  }
  async startLanListener() {
    // Check the selected address and Bonjour as soon as LAN mode is saved.
    this.relayStarting = this.connectRelay();
    try { await this.relayStarting; }
    catch (error) { await this.closeNetwork({ preserveRecovery: true }); throw error; }
  }
  async closeNetwork({ preserveRecovery = false } = {}) {
    if (!preserveRecovery) this.recovery?.clear();
    clearInterval(this.lanTimer); this.lanTimer = null;
    const monitor = this.monitor, tunnel = this.tunnel, relay = this.relay, publication = this.lanPublication;
    this.lanPublication = null;
    this.monitor = null; this.tunnel = null; this.relay = null;
    this.relayStarting = null; this.relayUrl = null; this.inviteOrigin = null; this.hostnameAvailable = false; this.activeLanAddress = null;
    let failure;
    try { await (await publication)?.close(); } catch (error) { failure = error; }
    for (const resource of [monitor, tunnel, relay]) {
      try { await resource?.close(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }
  failLan(error) {
    return this.lanFailing ??= (async () => {
      this.pauseSharing();
      this.lastRestoreOrigin = null;
      try { await this.closeNetwork({ preserveRecovery: true }); }
      finally {
        this.setConnection({ state: 'unavailable', message: error.message });
        this.update({ phase: 'ready', public: false });
      }
    })().finally(() => { this.lanFailing = null; });
  }
  async verifyLanHealth(origin) {
    const result = await this.dependencies.checkHealth(origin, { signal: this.abort.signal, direct: true });
    if (!result.ok) throw new Error('本机无法连接所选内网地址的访客入口，请检查网络连接或选择其他可用地址。');
  }
  async updateLanHostname(relay) {
    const current = () => !this.closed && this.relay === relay;
    if (!current()) return;
    const { hostname: address, port } = new URL(relay.inviteOrigin);
    // The promise belongs to the listener. Its record must be withdrawn before
    // another interface can advertise the same name and port.
    this.lanPublication ??= this.dependencies.publishLanBonjour(address, Number(port), { signal: this.abort.signal }).catch(() => null);
    const publication = await this.lanPublication;
    if (!current()) return;
    let verified = false;
    try { verified = publication && await publication.isCurrent(); } catch { /* Use numeric access. */ }
    if (!current()) return;
    relay.setLanHostname(verified ? publication.hostname : null, verified ? publication.entryHostname : null);
    if (verified) {
      const origins = [relay.guestOrigin, relay.entryOrigin].filter(Boolean);
      const checks = await Promise.all(origins.map(origin => this.dependencies.checkHealth(origin, {
        signal: this.abort.signal, direct: true, expectedAddress: address,
      }).catch(() => ({ ok: false }))));
      if (!current()) return;
      if (checks.some(result => !result.ok)) relay.setLanHostname(null);
    } else {
      await publication?.close();
      if (!current()) return;
      this.lanPublication = null;
    }
    const available = relay.guestOrigin !== relay.inviteOrigin;
    const changed = this.hostnameAvailable !== available;
    this.hostnameAvailable = available;
    if (changed && this.connection.state === 'local') this.setConnection(this.connection);
  }
  checkLanAddress(forceNameCheck = false) {
    if (this.closed || this.networkChanging || !this.networkMode.intranetOnly || !this.activeLanAddress) return Promise.resolve();
    const relay = this.relay;
    if (this.lanCheck?.relay === relay) return this.lanCheck.promise;
    const current = () => !this.closed && !this.networkChanging && this.relay === relay;
    const promise = (async () => {
      try {
        this.dependencies.selectLanAddress(this.activeLanAddress);
        await this.verifyLanHealth(this.inviteOrigin);
      } catch (error) {
        if (current()) { await this.failLan(error); throw error; }
        return;
      }
      if (current() && (forceNameCheck || Date.now() >= this.nextLanNameCheck)) {
        await this.updateLanHostname(relay);
        if (current()) this.nextLanNameCheck = Date.now() + 30000;
      }
      if (current()) this.owner?.checkConnections?.();
    })().finally(() => { if (this.lanCheck?.relay === relay) this.lanCheck = null; });
    this.lanCheck = { relay, promise };
    return promise;
  }
  async checkConnection() {
    if (this.closed) throw new Error('共享服务已关闭');
    if (this.networkChanging) throw new Error('正在切换访问范围，请等待完成');
    if (this.networkMode.intranetOnly) {
      if (this.activeLanAddress) await this.checkLanAddress(true); else await this.ensureRelay();
      return;
    }
    if (this.monitor) await this.monitor.check();
    else await this.ensureRelay();
  }
  checkManagerPlugins() {
    if (this.closed || !this.hostHub) return;
    const installers = [['codex', this.dependencies.ensureCodexAgentPlugin], ['claude-code', this.dependencies.ensureClaudeCodePlugin],
      ['deepseek-harness', this.dependencies.ensureDeepseekHarnessPlugin]];
    for (const [source, install] of installers) {
      if (!install || this.pluginChecks.has(source)) continue;
      const previous = this.pluginStatuses.get(source);
      const plugin = source === 'codex' ? 'co2-agent' : source;
      const started = performance.now();
      this.pluginStatuses.set(source, 'checking');
      const finish = (status, error) => {
        this.pluginStatuses.set(source, status);
        if (this.closed || this.abort.signal.aborted) return;
        const durationMs = Math.round(performance.now() - started);
        if (status === 'failed') {
          this.diagnostics?.record({ ...pluginFailure(error, plugin, 'AGENT_PLUGIN_INSTALL_FAILED', 'auto-install'), durationMs });
        } else if (previous !== status) {
          this.diagnostics?.record({ event: 'plugin-check', plugin, status, durationMs });
        }
      };
      const check = Promise.resolve().then(() => install({
        resourceRoot: this.options.resourceRoot, runtimeDir: this.p.runtimeDir, appPath: this.options.appPath, signal: this.abort.signal,
      })).then(({ status }) => finish(status), error => finish('failed', error))
        .finally(() => {
          this.pluginChecks.delete(source);
          if (!this.closed) this.owner?.notifyDesktopChanged?.();
        });
      this.pluginChecks.set(source, check);
    }
    this.owner?.notifyDesktopChanged?.();
  }
  async reconnectDesktop() {
    if (this.closed || !this.options.attach) throw new Error('日常 Codex 接入不可用');
    if (this.networkChanging) throw new Error('正在切换访问范围，请等待完成');
    // Reconnect the read/launch channel only. Native queue entries are never
    // submitted again, and stopped rooms still require an explicit re-share.
    try { await this.attachment?.reconnect?.(); }
    finally { if (!this.closed) this.owner?.notifyDesktopChanged?.(); }
  }
  rebuildRelay() {
    return this.rebuilding ??= this.replaceRelay().finally(() => { this.rebuilding = null; });
  }
  async replaceRelay() {
    if (this.closed) throw new Error('共享服务已关闭');
    if (this.networkChanging) throw new Error('正在切换访问范围，请等待完成');
    if (this.networkMode.intranetOnly) {
      this.revokeAll(); await this.closeNetwork();
      return this.ensureRelay({ replacement: true });
    }
    if (this.options.relayUrl) throw new Error('外部中继请检查连接，无法在此重建');
    if (this.connection.state === 'connecting') throw new Error('正在建立公网入口，请等待完成');
    this.recovery?.clear();
    this.setConnection({ state: 'connecting' });
    this.pauseSharing();
    const previous = this.tunnel; this.tunnel = null;
    if (this.relay?.guestProbeId) this.relay.setAllowedOrigins([]);
    await this.monitor?.close(); this.monitor = null;
    if (previous) this.diagnostics?.record({ event: 'public-tunnel', phase: 'closed', operation: 'rebuild-relay' });
    await previous?.close();
    this.relayStarting = null;
    return this.ensureRelay({ replacement: true });
  }
  monitorPublic(origin, checkHealth = this.dependencies.checkHealth) {
    this.monitor = new PublicHealth({ origin, checkHealth, signal: this.abort.signal,
      intervalMs: this.options.healthIntervalMs ?? 30000, timeoutMs: this.relay?.guestProbeId ? 10000 : 5000,
      onCheck: () => this.owner?.checkConnections?.(), onStatus: state => {
        if (this.tunnel && state.reason && (state.reason !== this.connection.reason || state.httpStatus !== this.connection.httpStatus)) {
          this.diagnostics?.record({ event: 'public-tunnel', phase: 'checking', ...state });
        }
        this.setConnection(state);
      } }).start();
    this.setConnection({ state: 'online', checkedAt: Date.now(), failures: 0 });
  }
  async connectRelay() {
    const o = this.options, signal = this.abort.signal;
    signal.throwIfAborted();
    if (this.networkMode.intranetOnly) {
      this.setConnection({ state: 'connecting' });
      const address = this.dependencies.selectLanAddress(this.networkMode.lanAddress ?? undefined);
      const saved = this.lanSettings.get();
      if (!saved.intranetOnly || saved.lanAddress !== address) await this.lanSettings.set({ intranetOnly: true, lanAddress: address });
      this.networkMode = { intranetOnly: true, lanAddress: address };
      const fixedPort = this.lanSettings.getPort();
      if (fixedPort) await this.enableLanRecovery(`http://${address}:${fixedPort}`);
      signal.throwIfAborted();
      this.relay = await this.dependencies.startRelay({ host: '127.0.0.1', port: 0, lanAddress: address, lanListenPort: fixedPort ?? 0,
        resumeLanRoom: (proof, origin) => this.owner?.resumeLanRoom(proof, origin),
        recovery: this.recovery, registrationSecret: this.registrationSecret, publicDir: path.join(o.resourceRoot, 'public') });
      signal.throwIfAborted();
      const origin = this.relay.inviteOrigin, chosenPort = origin && Number(new URL(origin).port);
      if (!chosenPort || origin !== `http://${address}:${chosenPort}`) throw new Error('内网中继未提供所选地址的访客入口');
      if (fixedPort && chosenPort !== fixedPort) throw new Error('内网入口端口与保存记录不一致');
      await this.verifyLanHealth(origin);
      signal.throwIfAborted();
      this.dependencies.selectLanAddress(address);
      if (!fixedPort) await this.lanSettings.setPort(chosenPort);
      await this.enableLanRecovery(origin);
      this.relay.setAllowedOrigins([origin]);
      await this.updateLanHostname(this.relay);
      signal.throwIfAborted();
      this.nextLanNameCheck = Date.now() + 30000;
      this.activeLanAddress = address; this.relayUrl = this.relay.url; this.inviteOrigin = origin;
      this.lanTimer = setInterval(() => { void this.checkLanAddress().catch(() => {}); }, o.lanCheckIntervalMs ?? 5000);
      this.lanTimer.unref?.();
      this.setConnection({ state: 'local' }); this.update({ phase: 'ready', public: false }); return this.relayUrl;
    }
    if (o.relayUrl) { this.relayUrl = o.relayUrl; this.inviteOrigin = new URL(o.relayUrl).origin; this.monitorPublic(this.relayUrl); this.update({ public: true }); return this.relayUrl; }
    const tunnelGuestsOnly = o.mode !== 'relay' && Boolean(o.publicMode || o.lazyPublic);
    if (!this.relay) {
      this.relay = await this.dependencies.startRelay({ host: o.bind ?? '127.0.0.1', port: o.port ?? 0,
        tunnelGuestsOnly, recovery: this.recovery, registrationSecret: this.registrationSecret, publicDir: path.join(o.resourceRoot, 'public') });
    }
    signal.throwIfAborted();
    if (!o.publicMode && !o.lazyPublic) {
      this.relayUrl = o.origin ? new URL(o.origin).origin : this.relay.url;
      this.inviteOrigin = this.relayUrl;
      this.setConnection({ state: 'local' });
      this.relay.setAllowedOrigins([this.relayUrl]); return this.relayUrl;
    }
    if (tunnelGuestsOnly && !this.relay.registrationUrl) throw new Error('公网连接尚未就绪，请稍后重试');
    this.update({ phase: 'connecting' });
    this.setConnection({ state: 'connecting', stage: 'tunnel' });
    this.diagnostics?.record({ event: 'public-tunnel', phase: 'starting' });
    let tunnel, activated = false, closeRequested = false, observedChild;
    const startupAbort = new AbortController();
    const observeExit = child => {
      if (!child || observedChild === child) return;
      observedChild = child;
      let exited = false;
      const onExit = (exitCode, exitSignal) => {
        if (exited) return;
        exited = true;
        // Observe from spawn, including startup failures before the normal
        // current-tunnel lifecycle listener is installed. No process output,
        // addresses, process identities or arbitrary signal text is retained.
        const phase = this.closed || closeRequested || child.killed || activated && this.tunnel !== tunnel ? 'closed' : activated ? 'stopped' : 'failed';
        this.diagnostics?.record({ event: 'public-tunnel', phase,
          ...(phase === 'failed' ? { code: 'PUBLIC_TUNNEL_EXITED' } : {}),
          ...(Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? { exitCode } : {}),
          ...(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGABRT', 'SIGSEGV', 'SIGPIPE'].includes(exitSignal) ? { signal: exitSignal } : {}) });
        if (!activated && phase === 'failed') startupAbort.abort(tunnelExitedError());
      };
      child.once('exit', onExit);
      if (child.exitCode != null || child.signalCode != null) {
        child.removeListener('exit', onExit);
        onExit(child.exitCode, child.signalCode);
      }
    };
    try {
      tunnel = await this.dependencies.startTunnel(this.relay.url, { binary: o.cloudflaredPath, signal,
        tokenFile: o.tunnelTokenFile, origin: o.origin, onSpawn: child => {
          observeExit(child);
          const identity = processIdentity(child.pid);
          if (identity) this.emit('resource', { kind: 'tunnel', pid: child.pid, fingerprint: identity.fingerprint });
        } });
      observeExit(tunnel.child);
    } catch (error) {
      this.diagnostics?.record({ event: 'public-tunnel', phase: 'failed', code: error.code });
      throw error;
    }
    try {
      this.relay.setAllowedOrigins(tunnelGuestsOnly ? [tunnel.url] : [this.relay.url, tunnel.url]);
      const guestProbeId = this.relay.guestProbeId;
      if (tunnelGuestsOnly && !guestProbeId) throw new Error('公网连接尚未就绪，请稍后重试');
      const checkRoute = (origin, options) => this.dependencies.checkHealth(origin, { ...options, guestProbeId });
      const readySignal = AbortSignal.any([signal, startupAbort.signal]);
      if (signal.aborted) throw new DOMException('Sharing service closed', 'AbortError');
      startupAbort.signal.throwIfAborted();
      const timeoutMs = o.publicHealthTimeoutMs ?? 120000;
      this.setConnection({ state: 'connecting', stage: 'health', timeoutMs });
      this.diagnostics?.record({ event: 'public-tunnel', phase: 'checking' });
      await waitForPublicHealth(tunnel.url, { checkHealth: checkRoute, signal: readySignal,
        timeoutMs, graceMs: o.tunnelTokenFile ? 0 : o.quickTunnelDnsGraceMs,
        onFailure: details => this.diagnostics?.record({ event: 'public-tunnel', phase: 'checking', ...details }) });
      readySignal.throwIfAborted();
      this.tunnel = tunnel;
      activated = true;
      this.diagnostics?.record({ event: 'public-tunnel', phase: 'ready' });
      tunnel.child?.once('exit', () => {
        if (!this.closed && this.tunnel === tunnel) {
          if (tunnelGuestsOnly) this.relay.setAllowedOrigins([]);
          this.recovery?.clear();
          this.tunnel = null; void this.monitor?.close(); this.monitor = null;
          this.pauseSharing(); this.relayStarting = null;
          this.setConnection({ state: 'stopped' }); this.update({ public: false, phase: 'ready' });
        }
      });
      this.monitorPublic(tunnel.url, checkRoute);
      this.relayUrl = tunnel.url; this.inviteOrigin = tunnel.url; this.update({ phase: 'ready', public: true }); return this.relayUrl;
    } catch (error) {
      const failure = !signal.aborted && startupAbort.signal.aborted ? startupAbort.signal.reason : error;
      closeRequested = true;
      if (tunnelGuestsOnly) this.relay?.setAllowedOrigins([]);
      this.diagnostics?.record({ event: 'public-tunnel', phase: 'failed', code: failure.code,
        reason: failure.reason, httpStatus: failure.httpStatus, failures: failure.failures });
      await tunnel.close(); throw failure;
    }
  }
  revokeAll() { this.owner?.revokeAll(); }
  pauseSharing() {
    if (this.owner?.pauseAll) this.owner.pauseAll();
    else this.owner?.revokeAll();
  }
  async dispose({ strict = false } = {}) {
    let failure;
    for (const fn of this.cleanup.splice(0).reverse()) {
      try { await fn(); } catch (error) { failure ??= error; }
    }
    if (strict && failure) throw failure;
  }
  close() {
    return this.closing ??= (async () => {
      this.closed = true; this.abort.abort(new Error('Sharing service closed'));
      this.diagnostics?.record({ event: 'service-lifecycle', phase: 'stopped' });
      if (!this.preserveLanRecovery()) this.recovery?.clear();
      this.pauseSharing();
      await this.starting?.catch(() => {});
      await this.relayStarting?.catch(() => {});
      await this.rebuilding?.catch(() => {});
      await this.networkChanging?.catch(() => {});
      await this.lanFailing?.catch(() => {});
      // Finish the durable checkpoint while the exclusive service lease is
      // still held; another helper must never observe a half-closed snapshot.
      let checkpointError = this.startupCleanupError;
      try { this.recovery?.close({ preserve: this.preserveLanRecovery() }); }
      catch (error) { checkpointError = error; }
      try { await this.dispose({ strict: true }); } catch (error) { checkpointError ??= error; }
      if (checkpointError) throw checkpointError;
      this.update({ phase: 'stopped', rooms: 0, pending: 0, public: false });
    })();
  }
}
