import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CAPABILITY_IDS, supports } from '../../lib/host-protocol.mjs';
import { listProviderSessions, openHostSession } from '../../lib/host-session.mjs';

// The contract every host plugin must pass, whatever Desktop it serves. A
// driver lets the test act as the Desktop's user: it names a session that has
// some history and reports what a delivered message looks like afterwards.
//
// driver = {
//   sessionId,                       // a session with at least one exchange
//   afterDeliver(deliveryId, text),  // make the Desktop record the message (optional)
// }
export async function hostProviderContract(connection, driver) {
  const caps = connection.capabilities;
  assert.deepEqual(Object.keys(caps).sort(), [...CAPABILITY_IDS].sort(), 'every capability is declared');

  const list = await listProviderSessions(connection);
  assert.ok(list.sessions.some(session => session.id === driver.sessionId), 'sessions/list names the driver session');

  // A session that was never opened cannot be read.
  await assert.rejects(connection.request('session/read', { sessionId: driver.sessionId }), { code: 'session_not_open' });

  const session = await openHostSession(connection, driver.sessionId);
  const view = await session.read();
  assert.ok(['running', 'idle'].includes(view.status));
  const messages = view.turns.flatMap(turn => turn.items).filter(item => item.type === 'message');
  assert.ok(messages.some(item => item.role === 'user') && messages.some(item => item.role === 'assistant'), 'reads both sides');

  // A delivery the owner revoked before the write never reaches the Desktop.
  if (supports(caps, 'deliver.confirm')) {
    let allowed = true;
    const revoked = session.deliver({ text: 'Contract revoked text', author: { name: 'Contract', role: 'guest' }, check: () => allowed });
    allowed = false;
    await assert.rejects(revoked, error => error.outcome === 'notSubmitted');
  }

  const deliveryId = randomUUID(), text = `Contract message ${deliveryId.slice(0, 8)}`;
  const result = await session.deliver({ text, author: { name: 'Contract', role: 'agent' }, deliveryId });
  assert.ok(['queued', 'delivered'].includes(result.outcome));
  await driver.afterDeliver?.(deliveryId, text);
  const after = (await session.read()).turns.flatMap(turn => turn.items).find(item => item.type === 'message' && item.text === text);
  assert.ok(after, 'the delivered text appears in the session');
  if (supports(caps, 'deliver.author-binding')) assert.equal(after.inputId, deliveryId, 'the delivery ID comes back for attribution');
  session.close();
  return { view, session };
}
