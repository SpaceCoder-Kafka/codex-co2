import { exportPages } from './host-provider-sdk.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { validateHello, PROTOCOL, protocolError, IMPORT_CAPABILITY, importMethods, FORK_CAPABILITY, forkMethods, PROJECT_CAPABILITY, projectMethods, supports } from './host-protocol.mjs';

// An in-process host connection. It serves a provider's handlers with the same
// contract as a hub connection: the hello is validated, every request and
// result makes a JSON round trip, sessions must be opened first, errors carry
// code and outcome, and delivery/confirm goes back through the session client.
// Used where a Desktop backend lives in the same process (the isolated and
// demo runtimes, and tests).

export function createLoopbackConnection({ provider, instance = { id: 'loopback' }, capabilities, handlers }) {
  const hello = validateHello({ type: 'hello', protocol: PROTOCOL, generation: 'loopback', provider, instance, capabilities }, 'loopback');
  const connection = new EventEmitter();
  const opened = new Set();
  const hub = { requestHandlers: new Map(), handle(method, fn) { this.requestHandlers.set(method, fn); } };
  const wire = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const fail = error => Object.assign(new Error(String(error?.message ?? 'provider_error').slice(0, 500)),
    { code: typeof error?.code === 'string' ? error.code : 'provider_error',
      ...(['notSubmitted', 'unknown', 'rejected'].includes(error?.outcome) ? { outcome: error.outcome } : {}) });
  const needOpen = id => { if (!opened.has(id)) throw protocolError('session_not_open'); };
  const confirm = deliveryId => Promise.resolve(hub.requestHandlers.get('delivery/confirm')?.(connection, { deliveryId }) ?? { allowed: false })
    .then(result => result?.allowed === true, () => false);
  const pages = exportPages(handlers, opened, () => hello.capabilities);
  const methods = {
    ...projectMethods(handlers, () => !closed && supports(hello.capabilities, PROJECT_CAPABILITY)),
    ...forkMethods(handlers, () => !closed && supports(hello.capabilities, FORK_CAPABILITY)),
    ...importMethods(handlers, () => !closed && supports(hello.capabilities, IMPORT_CAPABILITY)),
    'sessions/list': params => handlers.listSessions(params),
    'session/open': async ({ sessionId, focus, loadIfNeeded }) => {
      const result = await handlers.openSession(sessionId, { focus: focus === true, loadIfNeeded: loadIfNeeded === true });
      opened.add(sessionId); return handlers.exportSession ? { ...result, exportPages: true } : result;
    },
    'session/exportPage': pages.read,
    'session/read': ({ sessionId }) => { needOpen(sessionId); return handlers.readSession(sessionId, hello.capabilities); },
    'session/deliver': params => { needOpen(params.sessionId); return handlers.deliver(params, { confirm: () => confirm(params.deliveryId) }); },
    'session/readAttachment': params => { needOpen(params.sessionId); return handlers.readAttachment(params); },
    'session/close': async ({ sessionId }) => { pages.discard(sessionId); opened.delete(sessionId); await handlers.closeSession?.(sessionId); return {}; },
    'session/setAttachments': async ({ sessionId, allowed }) => { needOpen(sessionId); await handlers.setAttachments?.(sessionId, allowed === true); return {}; },
  };
  let closed = false;
  Object.defineProperty(connection, 'closed', { get: () => closed });
  Object.assign(connection, { ...hello, id: randomUUID(), hub, ready: true,
    async request(method, params = {}) {
      if (closed) throw Object.assign(protocolError('provider_disconnected'), { outcome: method === 'session/deliver' ? 'unknown' : undefined });
      const handler = methods[method];
      if (!Object.hasOwn(methods, method)) throw protocolError('method_not_found');
      try { return wire(await handler(wire(params))) ?? {}; } catch (error) { throw fail(error); }
    },
    // Provider-side notifications (session/changed, session/closed).
    notifyFromProvider(method, params) {
      if (closed || !opened.has(params?.sessionId)) return;
      if (method === 'session/closed') { pages.discard(params.sessionId); opened.delete(params.sessionId); }
      connection.emit('notification', method, wire(params));
    },
    close(reason = 'closed') {
      if (closed) return;
      closed = true;
      for (const id of opened) pages.discard(id);
      opened.clear(); handlers.closeAll?.();
      connection.emit('closed', reason);
    },
  });
  return connection;
}
