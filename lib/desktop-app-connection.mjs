import { EventEmitter } from 'node:events';
import { pluginFailure } from './plugin-diagnostics.mjs';

const failure = (message, code = 'DESKTOP_APP_DISCONNECTED') => Object.assign(new Error(message), { code });
const installationStates = new Set(['ready', 'install-required', 'update-required', 'disabled']);
const failureCodes = new Set(['DESKTOP_BRIDGE_OPERATION_FAILED', 'DESKTOP_BRIDGE_SOURCE_CONFLICT',
  'DESKTOP_BRIDGE_UPDATE_FAILED', 'DESKTOP_BRIDGE_INSTALL_PENDING', 'DESKTOP_BRIDGE_DISABLED',
  'MARKETPLACE_CONFLICT', 'desktop_bridge_connect_timeout', 'DESKTOP_APP_DISCONNECTED']);

// Keep the listener alive while Desktop is absent. Automatic checks may recover
// an existing plugin. Only a separate manager action may open its status page.
export function createDesktopAppConnection({ bridge, launcher, signal, catalog, openThread, recoveryWaitMs = 3000,
  retryDelaysMs = [2000, 6000, 15000], connectWaitMs = process.platform === 'win32' ? 60000 : 30000 }) {
  const events = new EventEmitter(), abort = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  let installation, state = 'checking', published = false, closed = false, needsRotation = false;
  let operation, interactive, closing, retryTimer, waitingAttempt = 0;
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
  function cancelRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  lifetime.addEventListener('abort', cancelRetry, { once: true });
  function online() {
    if (connected()) { cancelRetry(); needsRotation = false; publish('connected'); }
  }
  function offline(reason) {
    const recover = published;
    needsRotation = true;
    publish(installation === 'ready' ? 'recovering' : state, reason);
    if (recover && !operation) void check();
  }
  function retryWithContext(attempt) {
    // Only a plugin retaining a real caller can use a fresh generation.
    // Keep the current listener available throughout the backoff.
    if (attempt >= retryDelaysMs.length) { publish('retry-required'); return; }
    retryTimer = setTimeout(() => {
      if (!lifetime.aborted && !connected() && !interactive) void run('check', attempt + 1);
    }, retryDelaysMs[attempt]);
    retryTimer.unref();
    publish('retrying');
  }
  function sourceContext() {
    // A late caller can still complete this handshake. Resume the remaining
    // retry budget if its native request fails, without opening the App.
    if (state === 'connect-required' && !closed && !lifetime.aborted && !connected()) {
      retryWithContext(waitingAttempt);
    }
  }
  bridge.on('source-context', sourceContext);
  bridge.on('connected', online);
  bridge.on('disconnected', offline);
  const capabilitiesChanged = () => { if (connected()) events.emit('state-changed'); };
  bridge.on('capabilities-changed', capabilitiesChanged);

  async function wait(timeoutMs) {
    try { await bridge.waitConnected({ timeoutMs, signal: lifetime }); }
    catch (error) { if (error.code !== 'desktop_bridge_connect_timeout') throw error; }
  }
  async function returnToThread(target, source, openedAt) {
    // Keep navigation outside the connection lifecycle. A missing index or a
    // rejected deep link must never turn a successful handshake into a failure.
    try {
      if (await catalog.returnTarget(target) !== target) return;
      if (!connected() || bridge.sourceThreadId !== source || Date.now() - openedAt > 10000) return;
      await openThread(target);
    } catch {}
  }
  async function perform(intent, attempt, returnThreadId) {
    guard();
    await bridge.ready;
    guard();
    if (!connected() && !attempt) publish('checking');
    const status = await launcher.checkInstallation();
    guard();
    if (!installationStates.has(status)) throw failure('无法核实 Co² 桥接插件状态');
    if (status !== 'ready') needsRotation = true;
    installation = status;
    if (status !== 'ready') {
      publish(status);
      if (intent !== 'reconnect') return;
      if (status === 'disabled') throw failure('Co² 桥接插件已停用。请在 Codex 的插件管理中启用后检查连接。', 'DESKTOP_BRIDGE_DISABLED');
      publish('installing');
      await launcher.ensureInstalled();
      guard();
      installation = await launcher.checkInstallation();
      guard();
      if (installation !== 'ready') throw failure('请在 Codex 中完成 Co² 桥接插件安装后重试。', 'DESKTOP_BRIDGE_INSTALL_PENDING');
    }
    if (connected() && !needsRotation) { publish('connected'); return; }
    if (!attempt) publish('recovering');
    if (needsRotation) {
      await bridge.reconnect();
      guard();
      needsRotation = false;
    }
    await wait(recoveryWaitMs);
    // A connected listener may already have closed the manager. Check the
    // live state here, not a snapshot returned by the async wait.
    guard();
    if (connected()) { publish('connected'); return; }
    // Snapshot before the page opens. A background turn may reorder the list
    // during the handshake. Recheck the live caller after asynchronous I/O.
    let target;
    if (intent === 'open-bridge' && !bridge.hasSourceContext && catalog && openThread) {
      try { target = await catalog.returnTarget(returnThreadId); } catch {}
      guard();
      if (connected()) { publish('connected'); return; }
    }
    needsRotation = true;
    if (bridge.hasSourceContext) {
      if (!interactive || intent !== 'check') retryWithContext(attempt);
      return;
    }
    if (intent !== 'open-bridge') {
      // Restarted Desktop plugins have no caller until the App is opened.
      // Rotating the descriptor alone cannot give them one.
      waitingAttempt = attempt;
      publish('connect-required');
      return;
    }
    publish('connecting');
    const openedAt = Date.now();
    await launcher.openBridge();
    guard();
    await wait(connectWaitMs);
    guard();
    if (!connected()) {
      waitingAttempt = 0;
      publish(bridge.hasSourceContext ? 'retry-required' : 'connect-required');
      throw failure('desktop_bridge_connect_timeout', 'desktop_bridge_connect_timeout');
    }
    publish('connected');
    if (target && target !== bridge.sourceThreadId) void returnToThread(target, bridge.sourceThreadId, openedAt);
  }
  function run(intent, attempt = 0, returnThreadId) {
    if (operation) return operation;
    cancelRetry();
    const started = performance.now();
    operation = Promise.resolve().then(() => perform(intent, attempt, returnThreadId)).catch(error => {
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
        } else if (!['connect-required', 'retry-required', 'disabled'].includes(state)) {
          installation = undefined;
          publish('unavailable', error);
        }
      }
      if (intent !== 'check') throw error;
    }).finally(() => { operation = null; });
    return operation;
  }
  function check() { return run('check'); }
  function reconnect({ openBridge = false, returnThreadId } = {}) {
    // Require a separate gesture when the plugin has no caller. Recheck
    // eligibility after any pending work and probe again before navigating.
    const eligible = () => state === 'connect-required' && !connected() && !bridge.hasSourceContext;
    if (openBridge === true && !eligible()) return interactive ?? Promise.resolve();
    cancelRetry();
    return interactive ??= Promise.resolve().then(async () => {
      while (operation) await operation.catch(() => {});
      guard();
      if (openBridge === true) {
        if (eligible()) await run('open-bridge', 0, returnThreadId);
        return;
      }
      const refreshLegacy = connected() && bridge.forkSupport === 'legacy';
      await run('reconnect');
      // A matching installation receipt says nothing about the plugin process
      // already loaded in Desktop. Only an explicit click may open its App.
      // Keep existing reads available even if the navigation fails.
      guard();
      if (refreshLegacy && connected() && bridge.forkSupport === 'legacy') {
        await launcher.openBridge();
        guard();
      }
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
    bridge.off('source-context', sourceContext);
    bridge.off('connected', online); bridge.off('disconnected', offline);
    bridge.off('capabilities-changed', capabilitiesChanged);
    publish('closed'); events.emit('closed');
    return closing = Promise.allSettled([operation, interactive]).then(() => bridge.close());
  }
  // A bridge facade keeps selection and every read fail-closed after a plugin
  // is disabled, removed, or fails its local-source verification.
  Object.assign(events, {
    ready: bridge.ready, check, reconnect, close,
    getInfo: () => ({ transport: 'desktop-app-tools', connected: connected(), state, canReconnect: !closed,
      ...(connected() && bridge.forkSupport && { forkSupport: bridge.forkSupport }) }),
    selectThread(id) { requireConnected(); return bridge.selectThread(id); },
    forkThread(id) { requireConnected(); return bridge.forkThread(id); },
    readPage(id, options) { requireConnected(); return bridge.readPage(id, options); },
  });
  return Object.defineProperties(events, {
    connected: { get: connected },
    supportsItemPaging: { get: () => bridge.supportsItemPaging },
    supportsFork: { get: () => connected() && bridge.supportsFork === true },
  });
}
