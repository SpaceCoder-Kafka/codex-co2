import path from 'node:path';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { paths, prepare, readJson, writeJson, resolveCli, start, acquireServiceLease } from './runtime.mjs';
import { startRelay } from './relay.mjs';
import { startOwner, secret } from './host.mjs';
import { startDesktopBridge } from './desktop-bridge.mjs';
import { startTunnel, validateTunnelOptions } from './tunnel.mjs';
import { checkHealth } from './network.mjs';
import { attachDesktopCompatible as attachDesktop } from './desktop-connect.mjs';
import { createHostHub } from './host-hub.mjs';
import { createClaudeCodeProvider } from './claude-code-provider.mjs';
import { createClaudeFork } from './claude-code-fork.mjs';
import { createCodexProvider } from './codex-provider.mjs';
import { withHostProviders, hostSources } from './host-sources.mjs';
import { createThreadCatalog } from './thread-catalog.mjs';
import { LanEndpoint, PublicEndpoint } from './sharing-endpoints.mjs';
import { openShareHistory } from './share-history.mjs';
import { openGuestPermissions } from './guest-permissions.mjs';
import { openShareApi } from './share-api.mjs';
import { openManagerSettings } from './manager-settings.mjs';
import { openMessageAuthorHistory } from './message-author-history.mjs';
import { openLanSettings, normalizeLanSettings } from './lan-settings.mjs';
import { lanInterfaces, selectLanAddress } from './lan-network.mjs';
import { publishLanBonjour } from './lan-bonjour.mjs';
import { ensurePrivateDirectory } from './platform.mjs';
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
    super(); this.options = options; this.dependencies = { openShareApi, startRelay, startOwner, startDesktopBridge, startTunnel, checkHealth, start, attachDesktop, createHostHub, startClaudeCodeProvider: options => createClaudeCodeProvider(options).start(), startCodexProvider: options => createCodexProvider(options).start(), lanInterfaces, selectLanAddress, publishLanBonjour, revealDiagnosticFile, ...dependencies };
    this.abort = new AbortController(); this.cleanup = []; this.closed = false; this.status = { phase: 'starting', rooms: 0, pending: 0, public: false };
    this.pluginChecks = new Map();
    this.pluginStatuses = new Map();
    this.publicEndpoint = new PublicEndpoint(this);
    this.lan = new LanEndpoint(this, { intranetOnly: false, lanAddress: null });
    this.cleanup.push(() => this.publicEndpoint.recovery?.close());
    this.cleanup.push(() => this.lan.recovery?.close({ preserve: this.lan.preserveLanRecovery() }));
  }
  // The preference is only a default for new invitations and legacy clients.
  // Existing rooms, recovery and network operations always select a specific endpoint.
  get defaultLan() {
    return this.perShare ? this.history?.lastIntranetOnly ?? this.lan.settings.intranetOnly : this.lan.settings.intranetOnly;
  }
  endpoint(intranetOnly = this.defaultLan) {
    if (typeof intranetOnly !== 'boolean' || (!this.perShare && intranetOnly !== this.defaultLan)) throw new Error('当前启动参数管理分享地址，无法在此切换');
    return intranetOnly ? this.lan : this.publicEndpoint;
  }
  get connection() { return this.endpoint().connection; }
  get relay() { return this.endpoint().relay; }
  get relayUrl() { return this.endpoint().relayUrl; }
  get recovery() { return this.endpoint().recovery; }
  get inviteOrigin() { return this.endpoint().inviteOrigin; }
  get monitor() { return this.publicEndpoint.monitor; }
  get tunnel() { return this.publicEndpoint.tunnel; }
  connectionChanged({ connection, intranetOnly }) {
    this.diagnostics?.record({ event: 'connection-state', state: connection.state, failures: connection.failures, intranetOnly });
    this.owner?.setConnection?.(connection, intranetOnly);
    this.update({ connection: this.publicEndpoint.connection, lanConnection: this.lan.connection });
  }
  setBackgroundEnabled(enabled) { return this.lan.setBackgroundEnabled(enabled); }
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
    this.perShare = this.networkConfigurable && o.intranetOnly === undefined;
    this.networkConfigurable = this.perShare || Boolean(o.intranetOnly && !o.lanAddress);
    this.lan.settings = this.networkConfigurable ? persistedNetwork : { intranetOnly: false, lanAddress: null };
    if (o.intranetOnly !== undefined) this.lan.settings = normalizeLanSettings({ intranetOnly: o.intranetOnly, lanAddress: o.intranetOnly ? o.lanAddress ?? null : null });
    if (this.lan.settings.intranetOnly && (o.mode !== 'host' || o.attach !== true)) throw new Error('Saved LAN-only sharing requires host --attach');
    if (!o.attach) await prepare(this.p);
    this.cleanup.push(() => this.publicEndpoint.closeNetwork());
    this.cleanup.push(() => this.lan.closeNetwork({ preserveRecovery: this.lan.preserveLanRecovery() }));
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
          // An install receipt can be current while Desktop still hosts the
          // old plugin. Report only the live capability, never a source ID.
          const support = desktop?.connected && ['legacy', 'native', 'unavailable'].includes(desktop.forkSupport)
            ? desktop.forkSupport : null;
          if (!this.closed && (this.status.desktopForkSupport ?? null) !== support) this.update({ desktopForkSupport: support });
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
          projectFor: async id => (await get()).projectFor?.(id) ?? null,
          forkStatus: async id => (await get()).forkStatus?.(id) ?? { status: 'unavailable', reason: 'bridge' },
          forkThread: async (...args) => (await get()).forkThread(...args),
          reconnect: intent => reconnecting ??= (async () => {
            if (stopped) throw new Error('共享服务已关闭');
            // The first successful get already establishes the connection.
            // Restarting it immediately would discard that fresh handshake.
            if (attaching || !attachment) {
              const value = await get();
              // Passive bridge setup can finish awaiting a user gesture. Carry
              // this explicit click through without restarting a healthy attach.
              if (value.checkConnection && value.desktopInfo?.connected !== true) await value.reconnect(intent);
              return;
            }
            if (attachment.reconnect) {
              await attachment.reconnect(intent);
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
          const claude = this.dependencies.startClaudeCodeProvider({ runtimeDirs: [this.p.runtimeDir], forker: createClaudeFork() });
          this.cleanup.push(() => claude.stop());
        }
        // Codex is served by its host provider too. The provider wraps the
        // attached Desktop (bridge or IPC); Co² core reaches it only through
        // the protocol. Without a connected provider the old path remains.
        if (o.codexProvider !== false) {
          const desktop = this.attachment;
          const backend = { listThreads: desktop.listThreads, selectThread: desktop.selectThread, rpcFactory: desktop.rpcFactory,
            projectFor: desktop.projectFor, forkStatus: desktop.forkStatus, forkThread: desktop.forkThread };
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
    if (this.lan.settings.intranetOnly) await this.lan.finishLanAddressMove();
    // A saved LAN address may disappear between launches. Keep management
    // available for repair, while refusing to share or open a public fallback.
    if (!o.lazyPublic && !this.lan.settings.intranetOnly) await this.ensureRelay(false);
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
      if (o.attach && o.hostPlugins && (this.perShare || this.lan.settings.intranetOnly)) {
        this.shareApi = await this.dependencies.openShareApi({ runtimeDir: this.p.runtimeDir,
          selectAddress: this.dependencies.selectLanAddress, selectedAddress: () => this.lan.settings.lanAddress,
          issue: request => this.owner.issueApiInvite(request), changed: () => this.owner?.syncApiAccess() });
        this.cleanup.push(() => this.shareApi.close());
      }
      this.owner = await this.dependencies.startOwner({ shareApi: this.shareApi, socketPath, relayUrl: this.relayUrl,
        resolveVisitorHostname: this.dependencies.resolveVisitorHostname,
        runtimeDir: this.p.runtimeDir,
        ...(this.attachment ? { rpcFactory: this.attachment.rpcFactory,
          listThreads: (query, verifyInstallation) => {
            if (verifyInstallation) this.checkManagerPlugins();
            return this.attachment.listThreads(query, verifyInstallation);
          },
          getThreadSources: () => hostSources(this.hostHub, this.pluginStatuses),
          forkSource: this.attachment.forkSource,
          selectThread: (id, options) => this.attachment.selectThread(id, options), attached: true } : {}),
        ensureRelay: (lan, address) => this.endpoint(lan).relayForShare(address), registrationSecret: this.registrationSecret,
        getLocalRegistrationUrl: lan => this.endpoint(lan).relay?.registrationUrl,
        getNetwork: () => this.getNetwork(), setNetwork: value => this.setNetwork(value),
        getInviteOrigin: lan => this.endpoint(lan).inviteOrigin,
        history: this.history, recovery: this.publicEndpoint.recovery, lanRecovery: this.lan.recovery, authorHistory: this.authorHistory, managerSettings: this.managerSettings, permissions: this.permissions,
        connection: this.publicEndpoint.connection, lanConnection: this.lan.connection,
        checkConnection: lan => this.checkConnection(lan), rebuildRelay: lan => this.endpoint(lan).rebuildRelay(),
        reconnectDesktop: intent => this.reconnectDesktop(intent), getDesktopConnection: () => this.attachment?.desktopInfo ?? null,
        collectDiagnostics: () => this.collectAndRevealDiagnostics(),
        ownerDir: path.join(o.resourceRoot, 'owner'), onDiagnostic, onState: state => this.update(state) });
      this.cleanup.push(() => this.owner.close({ preserveRecovery: this.lan.preserveLanRecovery() }));
      await this.shareApi?.start();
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
    if (this.networkConfigurable || this.lan.settings.intranetOnly) {
      // The owner can inspect or stop a paused share even when its old IP
      // is no longer bindable. Loading metadata never attaches to Desktop.
      const selected = this.lanSettings.get(), port = this.lanSettings.getPort();
      if (this.lan.preserveLanRecovery() && selected.lanAddress === this.lan.settings.lanAddress && port) {
        try { await this.lan.enableLanRecovery(`http://${selected.lanAddress}:${port}`); }
        catch { /* The broker's persistence-error handler disables access. */ }
      }
      // Keep checking the previously selected private address. Never choose a
      // replacement interface, public tunnel or a different port on failure.
      let restoring, nextRestore = 0;
      const retryLan = async () => {
        if (this.closed || !this.lan.settings.intranetOnly || !this.lan.settings.lanAddress || this.lan.networkChanging
          || this.lan.lanFailing || this.lan.persistenceFailed) return;
        const savedPort = this.lanSettings.getPort();
        const origin = savedPort && `http://${this.lan.settings.lanAddress}:${savedPort}`;
        if (!(o.deferDesktop && this.lan.preserveLanRecovery()) && (!origin || !this.lan.recovery?.restartRoomIds(origin).length)) return;
        if (!this.lan.relay) {
          try { await this.ensureRelay(true); } catch { return; }
        }
        if (this.lan.inviteOrigin && !restoring && (origin !== this.lan.lastRestoreOrigin || Date.now() >= nextRestore)) {
          this.lan.lastRestoreOrigin = origin;
          restoring = this.owner?.restoreLanRooms?.(this.lan.inviteOrigin)?.finally(() => {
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
      desktopConnected: desktop?.connected, desktopForkSupport: this.status.desktopForkSupport, public: this.status.public,
      intranetOnly: rooms.length ? rooms.every(room => room.intranetOnly) : this.defaultLan,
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
  ensureRelay(intranetOnly) { return this.endpoint(intranetOnly).ensureRelay(); }
  checkConnection(intranetOnly) { return this.endpoint(intranetOnly).checkConnection(); }
  checkLanAddress(force) { return this.lan.checkLanAddress(force); }
  async checkActiveConnections() {
    // A native network-change hint must never start an unused public tunnel.
    await Promise.all([this.monitor?.check(), this.lan.settings.intranetOnly && this.lan.checkConnection()]);
  }
  getNetwork() {
    let interfaces = [];
    try { interfaces = this.dependencies.lanInterfaces(); } catch {}
    return { intranetOnly: this.defaultLan, lanAddress: this.lan.settings.lanAddress, interfaces,
      configurable: Boolean(this.networkConfigurable), perShare: this.perShare === true,
      localOnly: !this.options.lazyPublic && !this.options.publicMode && !this.options.relayUrl && !this.options.origin,
      guestOrigin: this.lan.inviteOrigin ?? null, hostnameAvailable: this.lan.hostnameAvailable === true,
      restartRecoverySupported: process.platform !== 'win32' };
  }
  async setNetwork(value) {
    if (!this.networkConfigurable) throw new Error('当前启动参数管理分享地址，无法在此切换');
    return this.lan.setAddress(value);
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
  async reconnectDesktop({ openBridge = false, returnThreadId } = {}) {
    if (this.closed || !this.options.attach) throw new Error('日常 Codex 接入不可用');
    // Reconnect the read/launch channel only. Native queue entries are never
    // submitted again, and stopped rooms still require an explicit re-share.
    try {
      await this.attachment?.reconnect?.({ openBridge: openBridge === true,
        ...(openBridge === true && returnThreadId !== undefined && { returnThreadId }) });
      return this.attachment?.desktopInfo?.connected !== false;
    }
    finally { if (!this.closed) this.owner?.notifyDesktopChanged?.(); }
  }
  revokeAll() { this.owner?.revokeAll(); }
  pauseSharing(intranetOnly) {
    if (this.owner?.pauseAll) this.owner.pauseAll(intranetOnly);
    else this.owner?.revokeAll(intranetOnly);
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
      this.publicEndpoint.recovery?.clear();
      if (!this.lan.preserveLanRecovery()) this.lan.recovery?.clear();
      this.pauseSharing();
      await this.starting?.catch(() => {});
      await Promise.all([this.lan.settle(), this.publicEndpoint.settle()]);
      // Finish the durable checkpoint while the exclusive service lease is
      // still held; another helper must never observe a half-closed snapshot.
      let checkpointError = this.startupCleanupError;
      try { this.lan.recovery?.close({ preserve: this.lan.preserveLanRecovery() }); }
      catch (error) { checkpointError = error; }
      try { await this.dispose({ strict: true }); } catch (error) { checkpointError ??= error; }
      if (checkpointError) throw checkpointError;
      this.update({ phase: 'stopped', rooms: 0, pending: 0, public: false });
    })();
  }
}
