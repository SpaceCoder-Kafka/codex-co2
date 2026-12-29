import http from 'node:http';

// The fixture serves only synthetic Responses streams. It also acts as a deny
// proxy for every non-loopback destination inherited by the test backend.
export async function startResponsesFixture({ headlessActivity = false } = {}) {
  const requests = [];
  const blockedDestinations = [];
  const sockets = new Set();
  const socketErrors = [];
  const holds = [];
  let usageLimit = false;
  const releaseAll = new Set();
  const server = http.createServer(async (req, res) => {
    if (!req.url.startsWith('/') || req.method !== 'POST' || !req.url.endsWith('/responses')) {
      blockedDestinations.push(req.url);
      res.writeHead(502).end('External network disabled by test fixture');
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try { payload = JSON.parse(body); } catch {
      res.writeHead(400).end('Expected JSON');
      return;
    }
    requests.push(payload);
    if (usageLimit) {
      usageLimit = false;
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached',
        plan_type: 'plus', resets_at: Math.floor(Date.now() / 1000) + 1800, resets_in_seconds: 1800 } }));
      return;
    }
    const number = requests.length;
    const id = `synthetic-response-${number}`;
    const itemId = `synthetic-message-${number}`;
    const answer = `Synthetic answer ${number}`;
    const item = { type: 'message', role: 'assistant', id: itemId, content: [{ type: 'output_text', text: answer }] };
    const send = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    send({ type: 'response.created', response: { id } });
    if (headlessActivity && number === 1) {
      // A fixed, local-only tool round trip in the temporary project.
      const call = { type: 'function_call', id: 'fc_co2_local', call_id: 'call_co2_local', name: 'exec_command',
        arguments: JSON.stringify({ cmd: "printf 'CO2_SYNTHETIC_COMMAND_RESULT\\n' && printf 'synthetic file\\n' > co2-test-result.txt" }) };
      send({ type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } });
      send({ type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 0, delta: call.arguments });
      send({ type: 'response.output_item.done', output_index: 0, item: call });
      send({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end();
      return;
    }
    const hold = holds.shift();
    if (hold) {
      hold.arrive();
      await hold.released;
      releaseAll.delete(hold.release);
    }
    send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
    // Keep the stream open long enough to exercise native event delivery rather
    // than merely comparing history after a turn has already finished.
    await new Promise(resolve => setTimeout(resolve, 60));
    send({ type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: answer });
    await new Promise(resolve => setTimeout(resolve, 60));
    // Streaming assertions can explicitly keep the response open until the
    // consumer has observed a delta. Fixed delays cannot guarantee this when
    // the host batches snapshots or a concurrent test stalls the event loop.
    if (hold) { await hold.completed; releaseAll.delete(hold.complete); }
    send({ type: 'response.output_item.done', output_index: 0, item });
    send({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
  server.on('connect', (req, socket) => {
    blockedDestinations.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  server.on('connection', socket => {
    sockets.add(socket);
    // CONNECT hands ownership of the socket to this deny proxy. The backend
    // may reset it while being stopped; HTTP no longer handles its errors.
    socket.on('error', error => socketErrors.push(error));
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, requests, blockedDestinations,
    failNextWithUsageLimit() { usageLimit = true; },
    holdNextResponse({ holdCompletion = false } = {}) {
      let arrive, release, complete = () => {};
      const arrived = new Promise(resolve => { arrive = resolve; });
      const released = new Promise(resolve => { release = resolve; });
      const completed = holdCompletion ? new Promise(resolve => { complete = resolve; }) : Promise.resolve();
      holds.push({ arrive, release, released, complete, completed });
      releaseAll.add(release);
      if (holdCompletion) releaseAll.add(complete);
      return { arrived, release, complete };
    },
    async close() {
      for (const release of releaseAll) release();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      const unexpected = socketErrors.filter(error => error.code !== 'ECONNRESET');
      if (unexpected.length) throw new AggregateError(unexpected, 'Unexpected fixture socket errors');
    },
  };
}
