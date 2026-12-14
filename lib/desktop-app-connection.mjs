import { EventEmitter } from 'node:events';
import { pluginFailure } from './plugin-diagnostics.mjs';

const failure = (message, code = 'DESKTOP_APP_DISCONNECTED') => Object.assign(new Error(message), { code });
const installationStates = new Set(['ready', 'install-required', 'update-required', 'disabled']);
const failureCodes = new Set(['DESKTOP_BRIDGE_OPERATION_FAILED', 'DESKTOP_BRIDGE_SOURCE_CONFLICT',
  'DESKTOP_BRIDGE_UPDATE_FAILED', 'DESKTOP_BRIDGE_INSTALL_PENDING', 'DESKTOP_BRIDGE_DISABLED',
  'MARKETPLACE_CONFLICT', 'desktop_bridge_connect_timeout', 'DESKTOP_APP_DISCONNECTED']);

// Keep the listener alive while Desktop is absent. Automatic checks may recover
// an existing plugin, but only reconnect() (a local manager gesture) opens UI.
export function createDesktopAppConnection({ bridge, launcher, signal, recoveryWaitMs = 3000,
  connectWaitMs = process.platform === 'win32' ? 60000 : 30000 }) {
  const events = new EventEmitter(), abort = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  let installation, state = 'checking', published = false, closed = false, needsRotation = false;
  let operation, interactive, closing;
  const connected = () => !closed && !lifetime.aborted && installation === 'ready' && bridge.connected;
  const guard = () => { lifetime.throwIfAborted(); if (closed) throw failure('Codex 接入已关闭'); };
  function publish(next, reason) {
    const online = connected(), changed = state !== next;
    state = next;
    if (published !== online) {
      published = online;
      events.emit(online ? 'connected' : 'disconnected', reason);
    }
    if (changed) events.emit('state-changed');
  }
  function online() {
    if (connected()) { needsRotation = false; publish('connected'); }
  }
  function offline(reason) {
    const recover = published;
    needsRotation = true;
    publish(installation === 'ready' ? 'recovering' : state, reason);
    // One bounded attempt per lost connection, shared with manager checks.
    // A failed attempt waits for a local gesture or a late plugin handshake.
    if (recover && !operation) void check();
  }
  bridge.on('connected', online);
  bridge.on('disconnected', offline);

  async function wait(timeoutMs) {
    try { await bridge.waitConnected({ timeoutMs, signal: lifetime }); }
    catch (error) { if (error.code !== 'desktop_bridge_connect_timeout') throw error; }
    guard();
    return connected();
  }
  async function perform(allowNavigation) {
    guard();
    await bridge.ready;
    if (!connected()) publish('checking');
    const status = await launcher.checkInstallation();
    guard();
    if (!installationStates.has(status)) throw failure('无法核实 Co² 桥接插件状态');
    if (status !== 'ready') needsRotation = true;
    installation = status;
    if (status !== 'ready') {
      publish(status);
      if (!allowNavigation) return;
      if (status === 'disabled') throw failure('Co² 桥接插件已停用。请在 Codex 的插件管理中启用后检查连接。', 'DESKTOP_BRIDGE_DISABLED');
      publish('installing');
      await launcher.ensureInstalled();
      guard();
      installation = await launcher.checkInstallation();
      if (installation !== 'ready') throw failure('请在 Codex 中完成 Co² 桥接插件安装后重试。', 'DESKTOP_BRIDGE_INSTALL_PENDING');
    }
    if (connected() && !needsRotation) { publish('connected'); return; }
    publish('recovering');
    if (needsRotation) {
      await bridge.reconnect();
      guard();
      needsRotation = false;
    }
    if (await wait(recoveryWaitMs)) { publish('connected'); return; }
    if (!allowNavigation) {
      // A later manager check may retry a generation whose plugin handshake
      // failed once. Do not rotate now: a late handshake can still complete.
      needsRotation = true;
      publish('connect-required'); return;
    }
    // Recheck after the wait; a successful late handshake must not navigate.
    guard();
    if (connected()) { publish('connected'); return; }
    publish('connecting');
    await launcher.openBridge();
    guard();
    if (!await wait(connectWaitMs)) {
      publish('connect-required');
      throw failure('desktop_bridge_connect_timeout', 'desktop_bridge_connect_timeout');
    }
    publish('connected');
  }
  function run(allowNavigation) {
    if (operation) return operation;
    const started = performance.now();
    operation = Promise.resolve().then(() => perform(allowNavigation)).catch(error => {
      if (!closed && !lifetime.aborted) {
        const code = failureCodes.has(error.code) ? error.code : 'DESKTOP_BRIDGE_OPERATION_FAILED';
        const phase = state === 'installing' ? (installation === 'update-required' ? 'upgrade' : 'installation') : state;
        try {
          events.emit('diagnostic', { ...pluginFailure(error, 'co2-desktop-bridge', code, phase),
            durationMs: Math.round(performance.now() - started) });
        } catch {}
        if (state === 'installing' && ['install-required', 'update-required'].includes(installation)
          && ['DESKTOP_BRIDGE_INSTALL_PENDING', 'DESKTOP_BRIDGE_UPDATE_FAILED'].includes(code)) {
          publish(installation, error);
        } else if (!['connect-required', 'disabled'].includes(state)) {
          installation = undefined;
          publish('unavailable', error);
        }
      }
      if (allowNavigation) throw error;
    }).finally(() => { operation = null; });
    return operation;
  }
  function check() { return run(false); }
  function reconnect() {
    // A click arriving during passive recovery upgrades the pending intent;
    // it must not get swallowed by that check's unsuccessful result.
    return interactive ??= Promise.resolve().then(async () => {
      while (operation) await operation.catch(() => {});
      guard();
      return run(true);
    }).finally(() => { interactive = null; });
  }
  function requireConnected() {
    guard();
    if (!connected()) throw failure('Codex 尚未连接，请在 Co² 中连接后再分享会话。');
  }
  function close() {
    if (closing) return closing;
    closed = true;
    abort.abort(failure('Codex 接入已关闭', 'desktop_bridge_closed'));
    bridge.off('connected', online); bridge.off('disconnected', offline);
    publish('closed'); events.emit('closed');
    return closing = Promise.allSettled([operation, interactive]).then(() => bridge.close());
  }
  // A bridge facade keeps selection and every read fail-closed after a plugin
  // is disabled, removed, or fails its local-source verification.
  Object.assign(events, {
    ready: bridge.ready, check, reconnect, close,
    getInfo: () => ({ transport: 'desktop-app-tools', connected: connected(), state, canReconnect: !closed }),
    selectThread(id) { requireConnected(); return bridge.selectThread(id); },
    readPage(id, options) { requireConnected(); return bridge.readPage(id, options); },
  });
  return Object.defineProperties(events, {
    connected: { get: connected },
    supportsItemPaging: { get: () => bridge.supportsItemPaging },
  });
}
