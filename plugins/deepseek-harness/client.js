// The Desktop client is the only place that can select a native session.
// There is no import action or transcript in this side of the plugin.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-codex-co2',
  factory: () => ({
    inject: ['sessions', 'uiWorkspace'],
    apply(ctx) {
      if (location.protocol !== 'dsh-app:' || location.hostname !== 'app' || !window.dshDesktop) return;
      if (typeof ctx.sessions.refresh !== 'function' || typeof ctx.sessions.retain !== 'function'
        || typeof ctx.sessions.list?.getSnapshot !== 'function' || typeof ctx.uiWorkspace.openSession !== 'function') return;
      const url = new URL('api/codex-co2/reveal', document.baseURI).href;
      const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
      ctx.effect(() => {
        const lifetime = new AbortController();
        const send = async input => {
          const carrier = globalThis.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch.bind(globalThis);
          const result = await carrier(url, { method: 'POST', signal: lifetime.signal, headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input) });
          if (result.status !== 200) throw new Error('Unavailable');
          return JSON.parse(await result.text());
        };
        const listen = async () => {
          while (!lifetime.signal.aborted) {
            try {
              const request = await send({ action: 'wait' });
              if (!request) continue;
              const { nonce, sessionId } = request;
              if (!uuid.test(nonce) || !uuid.test(sessionId)) throw new Error('Invalid reveal request');
              let opened = false;
              try {
                const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)]);
                const cancelled = new Promise((_, reject) =>
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
                await Promise.race([ctx.sessions.refresh(), cancelled]);
                signal.throwIfAborted();
                const reference = ctx.sessions.retain(sessionId, { source: 'mainView', signal });
                try {
                  const binding = await Promise.race([reference.ready, cancelled]);
                  signal.throwIfAborted();
                  // The native ready promise can also settle on a failed
                  // history load. Do not navigate to an error or blank tab.
                  const view = binding.session.getSnapshot();
                  if (reference.sessionId !== sessionId || view.sessionId !== sessionId ||
                    view.openState !== 'open' || view.removed || view.blank) throw new Error('Session unavailable');
                  ctx.uiWorkspace.openSession(sessionId);
                } finally { reference.release(); }
                // Only the workspace's own main-view lease counts. Check
                // after releasing our temporary reference, like the sidebar.
                const row = ctx.sessions.list.getSnapshot().byId[sessionId];
                opened = (row?.retainedBy?.mainView ?? 0) > 0;
              } catch { /* Let the receiver offer a reveal-only retry. */ }
              await send({ action: 'ack', nonce, sessionId, opened });
            } catch {
              if (!lifetime.signal.aborted) await new Promise(resolve => setTimeout(resolve, 1500));
            }
          }
        };
        void listen();
        return () => lifetime.abort();
      }, 'co2: reveal saved sessions');
    },
  }),
});
