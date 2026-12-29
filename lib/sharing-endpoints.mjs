import path from 'node:path';
import { processIdentity } from './runtime.mjs';
import { lanInviteToken } from './host.mjs';
import { tunnelExitedError } from './tunnel.mjs';
import { PublicHealth, waitForPublicHealth } from './public-health.mjs';
import { InviteRecovery } from './invite-recovery.mjs';
import { clearRecoveryStore } from './recovery-store.mjs';
import { normalizeLanSettings } from './lan-settings.mjs';

// A listener, its guest origins, health and recovery broker belong to exactly
// one access scope. The Desktop attachment and authenticated manager are shared.
class SharingEndpoint {
  constructor(service, intranetOnly) {
    this.service = service;
    this.intranetOnly = intranetOnly;
    this.connection = { state: 'not-started' };
    if (service.options.mode !== 'relay' && !service.options.relayUrl) this.recovery = new InviteRecovery();
  }
  setConnection(connection) {
    this.connection = connection;
    this.service.connectionChanged(this);
  }
  ensureRelay({ replacement = false, lanAddress } = {}) {
    if (this.service.closed) return Promise.reject(new Error('Sharing service is closed'));
    if (this.networkChanging || this.lanFailing) return Promise.reject(new Error('正在处理网络连接，请等待完成'));
    if (this.rebuilding && !replacement) return this.rebuilding;
    return this.relayStarting ??= this.connectRelay(lanAddress).catch(async error => {
      this.relayStarting = null;
      await this.connectionFailed(error);
      throw error;
    });
  }
  rebuildRelay() {
    return this.rebuilding ??= this.replaceRelay().finally(() => { this.rebuilding = null; });
  }
  async settle() {
    await Promise.allSettled([this.relayStarting, this.rebuilding, this.networkChanging, this.lanFailing]);
  }
}

export class LanEndpoint extends SharingEndpoint {
  constructor(service, settings) {
    super(service, true);
    this.settings = settings;
    this.recovery?.on('persistence-error', () => {
      this.persistenceFailed = true;
      this.service.pauseSharing(true);
      void this.closeNetwork({ preserveRecovery: true }).catch(() => {});
      this.setConnection({ state: 'unavailable', message: '恢复记录无法安全保存，内网共享已暂停。请检查运行目录权限。' });
    });
  }
  preserveLanRecovery() { return this.service.options.persistentLan === true && this.settings.intranetOnly && !this.persistenceFailed; }
  async setBackgroundEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('后台运行设置无效');
    // OFF can arrive through the control socket before initialization finishes.
    // Wait until the sharing lease is held before touching its checkpoint.
    if (!this.service.starting) throw new Error('共享服务尚未就绪');
    await this.service.starting;
    if (this.service.closed) throw new Error('共享服务已关闭');
    if (enabled && this.persistenceFailed) throw new Error('恢复记录不可用，请检查运行目录');
    this.service.options.persistentLan = enabled;
    if (!enabled) {
      try {
        this.recovery?.disablePersistence();
        // A missing LAN interface can keep the old store unopened. Explicit
        // OFF must revoke that dormant snapshot too, before a later ON.
        clearRecoveryStore(path.join(this.service.p.runtimeDir, 'lan-invite-recovery.json'));
      } catch (error) {
        // Keep a failed erasure from being undone by ON in this same process.
        // The daemon has already saved enabled=false before calling us.
        this.persistenceFailed = true;
        throw error;
      }
    }
    if (this.settings.intranetOnly && this.inviteOrigin) {
      if (enabled) await this.enableLanRecovery(this.inviteOrigin);
      // API visits are valid for one live room only, even when the owner
      // enables background recovery while a visitor is present.
      for (const room of this.service.owner?.rooms?.values() ?? []) if (!room.closed && room.intranetOnly && !room.apiVisits && !room.expired()) {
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
    if (this.preserveLanRecovery()) await this.recovery?.enablePersistence(path.join(this.service.p.runtimeDir, 'lan-invite-recovery.json'), { origin });
  }
  async finishLanAddressMove() {
    const previous = this.service.lanSettings.previousAddress();
    if (!previous) return;
    const network = this.service.lanSettings.get(), port = this.service.lanSettings.getPort();
    const previousOrigin = `http://${previous}:${port}`, origin = `http://${network.lanAddress}:${port}`;
    const inviteForRoom = roomId => lanInviteToken(this.service.registrationSecret, roomId);
    if (this.preserveLanRecovery()) {
      await this.recovery.enablePersistence(path.join(this.service.p.runtimeDir, 'lan-invite-recovery.json'), { origin, previousOrigin, inviteForRoom });
    } else {
      this.recovery.moveLanRooms(previousOrigin, origin, inviteForRoom);
    }
    // Clear the durable intent only after the new checkpoint exists. If either
    // process or disk fails between writes the same move can finish on restart.
    await this.service.lanSettings.set(network);
  }
  async relayForShare(lanAddress) {
    // A share can choose the first interface. Moving an existing listener
    // requires the separate, explicit manager action.
    if (lanAddress && this.settings.lanAddress && lanAddress !== this.settings.lanAddress) {
      throw new Error('内网地址已变更，请重新生成邀请。');
    }
    if (this.activeLanAddress) {
      try { this.service.dependencies.selectLanAddress(this.activeLanAddress); }
      catch (error) { await this.failLan(error); throw error; }
    }
    const url = await this.ensureRelay({ lanAddress });
    if (lanAddress && lanAddress !== this.activeLanAddress) throw new Error('内网地址已变更，请重新生成邀请。');
    return url;
  }
  setAddress(value) {
    if (this.service.closed) return Promise.reject(new Error('共享服务已关闭'));
    if (this.networkChanging || this.lanFailing || this.rebuilding || this.connection.state === 'connecting') return Promise.reject(new Error('正在处理网络连接，请等待完成'));
    const desired = normalizeLanSettings(value);
    if (!desired.intranetOnly) return Promise.reject(new Error('请选择当前可用的内网地址。'));
    try { desired.lanAddress = this.service.dependencies.selectLanAddress(desired.lanAddress ?? undefined); }
    catch (error) { return Promise.reject(error); }
    const previous = this.settings.lanAddress;
    if (previous && desired.lanAddress !== previous && !value.lanAddress) return Promise.reject(new Error('请选择当前可用的内网地址。'));
    return this.networkChanging = (async () => {
      if (this.service.perShare) this.service.history?.preserveDefault(this.settings.intranetOnly);
      await this.finishLanAddressMove();
      if (previous === desired.lanAddress && this.activeLanAddress) return;
      if (previous && previous !== desired.lanAddress && this.service.lanSettings.getPort()) {
        this.service.pauseSharing(true);
        await this.closeNetwork({ preserveRecovery: true });
        await this.service.lanSettings.moveAddress(desired.lanAddress);
        this.settings = desired;
        await this.finishLanAddressMove();
      } else {
        await this.service.lanSettings.set(desired);
        this.settings = desired;
      }
      this.relayStarting = this.connectRelay();
      await this.relayStarting;
    })().catch(async error => {
      await this.connectionFailed(error);
      throw error;
    }).finally(() => { this.networkChanging = null; });
  }
  async connectionFailed(error) {
    await this.failLan(error);
  }
  async closeNetwork({ preserveRecovery = false } = {}) {
    if (!preserveRecovery) this.recovery?.clear();
    clearInterval(this.lanTimer); this.lanTimer = null;
    const relay = this.relay, publication = this.lanPublication;
    this.lanPublication = null;
    this.relay = null;
    this.relayStarting = null; this.relayUrl = null; this.inviteOrigin = null; this.hostnameAvailable = false; this.activeLanAddress = null;
    let failure;
    try { await (await publication)?.close(); } catch (error) { failure = error; }
    try { await relay?.close(); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  }
  failLan(error) {
    return this.lanFailing ??= (async () => {
      this.service.pauseSharing(true);
      this.lastRestoreOrigin = null;
      try { await this.closeNetwork({ preserveRecovery: true }); }
      finally {
        this.setConnection({ state: 'unavailable', message: error.code === 'EADDRINUSE'
          ? '原内网端口被占用，正在等待端口释放；旧邀请地址保持不变。' : error.message });
      }
    })().finally(() => { this.lanFailing = null; });
  }
  async verifyLanHealth(origin) {
    const result = await this.service.dependencies.checkHealth(origin, { signal: this.service.abort.signal, direct: true });
    if (!result.ok) throw new Error('本机无法连接所选内网地址的访客入口，请检查网络连接或选择其他可用地址。');
  }
  async updateLanHostname(relay) {
    const current = () => !this.service.closed && this.relay === relay;
    if (!current()) return;
    const { hostname: address, port } = new URL(relay.inviteOrigin);
    // The promise belongs to the listener. Its record must be withdrawn before
    // another interface can advertise the same name and port.
    this.lanPublication ??= this.service.dependencies.publishLanBonjour(address, Number(port), { signal: this.service.abort.signal }).catch(() => null);
    const publication = await this.lanPublication;
    if (!current()) return;
    let verified = false;
    try { verified = publication && await publication.isCurrent(); } catch { /* Use numeric access. */ }
    if (!current()) return;
    relay.setLanHostname(verified ? publication.hostname : null, verified ? publication.entryHostname : null);
    if (verified) {
      const origins = [relay.guestOrigin, relay.entryOrigin].filter(Boolean);
      const checks = await Promise.all(origins.map(origin => this.service.dependencies.checkHealth(origin, {
        signal: this.service.abort.signal, direct: true, expectedAddress: address,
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
    if (this.service.closed || this.networkChanging || !this.settings.intranetOnly || !this.activeLanAddress) return Promise.resolve();
    const relay = this.relay;
    if (this.lanCheck?.relay === relay) return this.lanCheck.promise;
    const current = () => !this.service.closed && !this.networkChanging && this.relay === relay;
    const promise = (async () => {
      try {
        this.service.dependencies.selectLanAddress(this.activeLanAddress);
        await this.verifyLanHealth(this.inviteOrigin);
      } catch (error) {
        if (current()) { await this.failLan(error); throw error; }
        return;
      }
      if (current() && (forceNameCheck || Date.now() >= this.nextLanNameCheck)) {
        await this.updateLanHostname(relay);
        if (current()) this.nextLanNameCheck = Date.now() + 30000;
      }
      if (current()) this.service.owner?.checkConnections?.(true);
    })().finally(() => { if (this.lanCheck?.relay === relay) this.lanCheck = null; });
    this.lanCheck = { relay, promise };
    return promise;
  }
  async checkConnection() {
    if (this.service.closed) throw new Error('共享服务已关闭');
    if (this.networkChanging) throw new Error('正在处理网络连接，请等待完成');
    if (this.activeLanAddress) await this.checkLanAddress(true); else await this.ensureRelay();
  }
  async replaceRelay() {
    if (this.service.closed) throw new Error('共享服务已关闭');
    if (this.networkChanging || this.lanFailing || this.connection.state === 'connecting') throw new Error('正在处理网络连接，请等待完成');
    this.service.owner?.revokeAll(true);
    await this.closeNetwork();
    return this.ensureRelay({ replacement: true });
  }
  async connectRelay(lanAddress) {
    const { options: o, abort: { signal }, lanSettings } = this.service;
    signal.throwIfAborted();
    if (this.persistenceFailed) throw new Error('恢复记录不可用，请检查运行目录');
    this.setConnection({ state: 'connecting' });
    const address = this.service.dependencies.selectLanAddress(this.settings.lanAddress ?? lanAddress);
    const saved = lanSettings.get();
    if (this.service.perShare) this.service.history?.preserveDefault(this.settings.intranetOnly);
    if (!saved.intranetOnly || saved.lanAddress !== address) await lanSettings.set({ intranetOnly: true, lanAddress: address });
    this.settings = { intranetOnly: true, lanAddress: address };
    const fixedPort = lanSettings.getPort();
    if (fixedPort) await this.enableLanRecovery(`http://${address}:${fixedPort}`);
    signal.throwIfAborted();
    this.relay = await this.service.dependencies.startRelay({ host: '127.0.0.1', port: 0, lanAddress: address, lanListenPort: fixedPort ?? 0,
      resumeLanRoom: (proof, origin) => this.service.owner?.resumeLanRoom(proof, origin),
      recovery: this.recovery, registrationSecret: this.service.registrationSecret, publicDir: path.join(o.resourceRoot, 'public') });
    signal.throwIfAborted();
    const origin = this.relay.inviteOrigin, chosenPort = origin && Number(new URL(origin).port);
    if (!chosenPort || origin !== `http://${address}:${chosenPort}`) throw new Error('内网中继未提供所选地址的访客入口');
    if (fixedPort && chosenPort !== fixedPort) throw new Error('内网入口端口与保存记录不一致');
    await this.verifyLanHealth(origin);
    signal.throwIfAborted();
    this.service.dependencies.selectLanAddress(address);
    if (!fixedPort) await lanSettings.setPort(chosenPort);
    await this.enableLanRecovery(origin);
    this.relay.setAllowedOrigins([origin]);
    await this.updateLanHostname(this.relay);
    signal.throwIfAborted();
    this.nextLanNameCheck = Date.now() + 30000;
    this.activeLanAddress = address; this.relayUrl = this.relay.url; this.inviteOrigin = origin;
    this.lanTimer = setInterval(() => { void this.checkLanAddress().catch(() => {}); }, o.lanCheckIntervalMs ?? 5000);
    this.lanTimer.unref?.();
    this.setConnection({ state: 'local' }); return this.relayUrl;
  }
}

export class PublicEndpoint extends SharingEndpoint {
  constructor(service) {
    super(service, false);
    this.relayUrl = service.options.relayUrl;
  }
  async closeNetwork() {
    const { monitor, tunnel, relay } = this;
    this.monitor = null; this.tunnel = null; this.relay = null;
    this.relayStarting = null; this.relayUrl = null; this.inviteOrigin = null;
    let failure;
    for (const resource of [monitor, tunnel, relay]) {
      try { await resource?.close(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }
  connectionFailed(error) {
    this.setConnection({ state: 'unavailable', message: error.message,
      ...(error.code === 'PUBLIC_HEALTH_TIMEOUT' && error.reason === 'dns' && { reason: 'dns' }) });
    this.service.update({ phase: 'ready', public: false });
  }
  async checkConnection() {
    if (this.service.closed) throw new Error('共享服务已关闭');
    if (this.monitor) await this.monitor.check();
    else await this.ensureRelay();
  }
  async relayForShare() {
    // The cached startup promise alone says nothing about current reachability.
    // A failed check must not revoke existing invitations or replace their URL.
    const monitor = this.monitor;
    if (monitor && this.tunnel && !this.rebuilding) {
      // Keep the room's current availability while showing this operation.
      this.service.owner?.setConnection?.({ ...this.connection, stage: 'recheck' }, false);
      const ready = await monitor.readyForShare();
      if (!ready || monitor !== this.monitor || this.service.closed || this.connection.state !== 'online') {
        if (monitor === this.monitor && this.connection.reason && this.connection.message) {
          throw Object.assign(new Error(this.connection.message), { code: 'PUBLIC_HEALTH_FAILED', reason: this.connection.reason });
        }
        throw new Error('公网连接尚未就绪，请稍后重试');
      }
    }
    return this.ensureRelay();
  }
  async replaceRelay() {
    if (this.service.closed) throw new Error('共享服务已关闭');
    if (this.service.options.relayUrl) throw new Error('外部中继请检查连接，无法在此重建');
    if (this.connection.state === 'connecting') throw new Error('正在建立公网入口，请等待完成');
    this.recovery?.clear();
    this.setConnection({ state: 'connecting' });
    this.service.pauseSharing(false);
    const previous = this.tunnel; this.tunnel = null;
    if (this.relay?.guestProbeId) this.relay.setAllowedOrigins([]);
    await this.monitor?.close(); this.monitor = null;
    if (previous) this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'closed', operation: 'rebuild-relay' });
    await previous?.close();
    this.relayStarting = null;
    return this.ensureRelay({ replacement: true });
  }
  monitorPublic(origin, checkHealth = this.service.dependencies.checkHealth) {
    this.monitor = new PublicHealth({ origin, checkHealth, signal: this.service.abort.signal,
      intervalMs: this.service.options.healthIntervalMs ?? 30000, timeoutMs: this.relay?.guestProbeId ? 10000 : 5000,
      onCheck: () => this.service.owner?.checkConnections?.(false), onStatus: state => {
        if (this.tunnel && state.reason && (state.reason !== this.connection.reason || state.httpStatus !== this.connection.httpStatus)) {
          this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'checking', ...state });
        }
        this.setConnection(state);
      } }).start();
    this.setConnection({ state: 'online', checkedAt: Date.now(), failures: 0 });
  }
  async connectRelay() {
    const o = this.service.options, signal = this.service.abort.signal;
    signal.throwIfAborted();
    if (o.relayUrl) { this.relayUrl = o.relayUrl; this.inviteOrigin = new URL(o.relayUrl).origin; this.monitorPublic(this.relayUrl); this.service.update({ public: true }); return this.relayUrl; }
    const tunnelGuestsOnly = o.mode !== 'relay' && Boolean(o.publicMode || o.lazyPublic);
    if (!this.relay) {
      this.relay = await this.service.dependencies.startRelay({ host: o.bind ?? '127.0.0.1', port: o.port ?? 0,
        tunnelGuestsOnly, recovery: this.recovery, registrationSecret: this.service.registrationSecret, publicDir: path.join(o.resourceRoot, 'public') });
    }
    signal.throwIfAborted();
    if (!o.publicMode && !o.lazyPublic) {
      this.relayUrl = o.origin ? new URL(o.origin).origin : this.relay.url;
      this.inviteOrigin = this.relayUrl;
      this.setConnection({ state: 'local' });
      this.relay.setAllowedOrigins([this.relayUrl]); return this.relayUrl;
    }
    if (tunnelGuestsOnly && !this.relay.registrationUrl) throw new Error('公网连接尚未就绪，请稍后重试');
    this.service.update({ phase: 'connecting' });
    return this.openTunnel(tunnelGuestsOnly);
  }
  async openTunnel(tunnelGuestsOnly, retry = false) {
    const o = this.service.options, signal = this.service.abort.signal;
    signal.throwIfAborted();
    // Only a fresh, unpublished Quick Tunnel may be replaced. Keep the same
    // manager request, local relay and selected host session throughout.
    const quickTunnel = Boolean(tunnelGuestsOnly && o.lazyPublic && !o.tunnelTokenFile && !o.origin);
    const retryFreshOnDns = !retry && quickTunnel;
    this.setConnection({ state: 'connecting', stage: retry ? 'dns-retry' : 'tunnel' });
    this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'starting' });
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
        const phase = this.service.closed || closeRequested || child.killed || activated && this.tunnel !== tunnel ? 'closed' : activated ? 'stopped' : 'failed';
        this.service.diagnostics?.record({ event: 'public-tunnel', phase,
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
      tunnel = await this.service.dependencies.startTunnel(this.relay.url, { binary: o.cloudflaredPath, signal,
        tokenFile: o.tunnelTokenFile, origin: o.origin, onSpawn: child => {
          observeExit(child);
          const identity = processIdentity(child.pid);
          if (identity) this.service.emit('resource', { kind: 'tunnel', pid: child.pid, fingerprint: identity.fingerprint });
        } });
      observeExit(tunnel.child);
    } catch (error) {
      this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'failed', code: error.code });
      throw error;
    }
    try {
      this.relay.setAllowedOrigins(tunnelGuestsOnly ? [tunnel.url] : [this.relay.url, tunnel.url]);
      const guestProbeId = this.relay.guestProbeId;
      if (tunnelGuestsOnly && !guestProbeId) throw new Error('公网连接尚未就绪，请稍后重试');
      const readySignal = AbortSignal.any([signal, startupAbort.signal]);
      let checkingDns = false;
      const onDnsFallback = () => {
        if (activated || checkingDns || readySignal.aborted) return;
        checkingDns = true;
        this.setConnection({ state: 'connecting', stage: 'dns-check' });
        this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'checking', reason: 'dns', fallback: 'cloudflare-dns' });
      };
      const checkRoute = (origin, options) => this.service.dependencies.checkHealth(origin,
        { ...options, guestProbeId, ...(quickTunnel && { quickTunnel, onDnsFallback }) });
      if (signal.aborted) throw new DOMException('Sharing service closed', 'AbortError');
      startupAbort.signal.throwIfAborted();
      const timeoutMs = o.publicHealthTimeoutMs ?? 120000;
      this.setConnection({ state: 'connecting', stage: 'health', timeoutMs, ...(retry && { dnsRetry: true }) });
      this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'checking' });
      await waitForPublicHealth(tunnel.url, { checkHealth: checkRoute, signal: readySignal,
        timeoutMs, retryFreshOnDns, graceMs: o.tunnelTokenFile ? 0 : o.quickTunnelDnsGraceMs,
        onFailure: details => this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'checking', ...details }) });
      readySignal.throwIfAborted();
      this.tunnel = tunnel;
      activated = true;
      this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'ready' });
      tunnel.child?.once('exit', () => {
        if (!this.service.closed && this.tunnel === tunnel) {
          if (tunnelGuestsOnly) this.relay.setAllowedOrigins([]);
          this.recovery?.clear();
          this.tunnel = null; void this.monitor?.close(); this.monitor = null;
          this.service.pauseSharing(false); this.relayStarting = null;
          this.setConnection({ state: 'stopped' }); this.service.update({ public: false, phase: 'ready' });
        }
      });
      this.monitorPublic(tunnel.url, checkRoute);
      this.relayUrl = tunnel.url; this.inviteOrigin = tunnel.url; this.service.update({ phase: 'ready', public: true }); return this.relayUrl;
    } catch (error) {
      const failure = !signal.aborted && startupAbort.signal.aborted ? startupAbort.signal.reason : error;
      closeRequested = true;
      if (tunnelGuestsOnly) this.relay?.setAllowedOrigins([]);
      this.service.diagnostics?.record({ event: 'public-tunnel', phase: 'failed', code: failure.code,
        reason: failure.reason, httpStatus: failure.httpStatus, failures: failure.failures });
      await tunnel.close();
      if (retryFreshOnDns && failure.code === 'PUBLIC_DNS_UNRESOLVED' && !this.service.closed && !signal.aborted
        && !this.tunnel && !this.monitor && !activated) return this.openTunnel(tunnelGuestsOnly, true);
      throw failure;
    }
  }
}
