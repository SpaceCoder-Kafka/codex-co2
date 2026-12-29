// Synthetic E2EE peers for tests. They speak the same sealed protocol as the
// guest page so integration tests exercise the real host and relay paths.
import { e2ee } from '../../lib/e2ee.mjs';

const relayFrames = new Set(['join', 'ping', 'hello', 'import-offer']);

// Wraps a `ws` client connected to /guest. Tests keep sending and receiving
// plaintext JSON; the wrapper performs the handshake and seals/opens frames.
// A join's `name` moves into the sealed identity message.
// `key` is the room e2eeKey, or a function of roomId for rooms created later.
export function sealedGuest(ws, { key: keyOption, onRaw, agent = false, visit, proof } = {}) {
  const keyFor = typeof keyOption === 'function' ? keyOption : () => keyOption;
  if (typeof keyOption !== 'function' && !e2ee.validKey(keyOption)) throw new Error('sealedGuest needs the room e2eeKey');
  let session = null, handshake = null, roomId = null, name = null;
  const state = { raw: [], get session() { return session; } };
  const rawSend = ws.send.bind(ws);
  ws.send = (data, ...rest) => {
    const message = typeof data === 'string' ? JSON.parse(data) : data;
    let frame = message;
    if (message.type === 'join' && !message.e2ee) {
      roomId = message.roomId; name = message.name;
      frame = { type: 'join', roomId: message.roomId, inviteToken: message.inviteToken, e2ee: true,
        ...(message.sessionId ? { sessionId: message.sessionId } : {}) };
    } else if (message.type === 'join') roomId = message.roomId;
    else if (!relayFrames.has(message.type) && message.type !== 'sealed') {
      if (!session) throw new Error('sealedGuest cannot send ' + message.type + ' before the handshake');
      frame = session.seal(message, message.type === 'upload-chunk' ? 'upload' : 'default');
    }
    state.raw.push({ direction: 'out', frame });
    return rawSend(JSON.stringify(frame), ...rest);
  };
  const emit = ws.emit.bind(ws);
  ws.emit = (event, ...args) => {
    if (event !== 'message') return emit(event, ...args);
    let message;
    try { message = JSON.parse(args[0]); } catch { return emit(event, ...args); }
    state.raw.push({ direction: 'in', frame: message });
    onRaw?.(message);
    if (message.type === 'pending' && !session && !handshake && roomId) {
      handshake = e2ee.guestHello({ key: keyFor(roomId), roomId, guestId: message.guestId });
      rawSend(JSON.stringify(handshake.message));
    } else if (message.type === 'handshake' && handshake) {
      session = handshake.accept(message.payload); handshake = null;
      rawSend(JSON.stringify(session.seal({ type: 'identity', name: name ?? 'Synthetic guest',
        ...(visit ? { visit, proof } : {}), ...(agent ? { client: 'agent' } : {}) })));
    } else if (message.type === 'data' && message.payload?.type === 'sealed' && session) {
      message = { ...message, payload: session.open(message.payload).message };
    }
    return emit('message', Buffer.from(JSON.stringify(message)), false);
  };
  return state;
}

// Paired sessions for unit tests that drive SharedRoom.receive() directly.
export function pairSessions({ key = e2ee.newKey(), roomId = 'room', guestId = 'guest' } = {}) {
  const hello = e2ee.guestHello({ key, roomId, guestId });
  const accepted = e2ee.hostAccept({ key, roomId, guestId, hello: hello.message });
  return { key, host: accepted.session, guest: hello.accept(accepted.message) };
}

// Gives fake guests already placed in room.guests a working session, and
// returns helpers to seal their payloads and read what the host delivered.
export function sealRoomGuests(room) {
  const guests = new Map();
  const attach = guestId => {
    const pair = pairSessions({ key: room.e2eeKey, roomId: room.roomId, guestId });
    const entry = room.guests.get(guestId);
    if (entry) entry.session = pair.host;
    guests.set(guestId, pair);
    return pair;
  };
  return {
    attach,
    seal(guestId, payload) {
      const pair = guests.get(guestId) ?? attach(guestId);
      const entry = room.guests.get(guestId);
      if (entry && entry.session !== pair.host) entry.session = pair.host;
      return pair.guest.seal(payload, payload.type === 'upload-chunk' ? 'upload' : 'default');
    },
    // Decode one relay frame the host sent ({ type: 'deliver', guestId, payload }).
    open(frame) {
      if (frame?.type !== 'deliver' || frame.payload?.type !== 'sealed') return frame;
      const pair = guests.get(frame.guestId);
      return pair ? { ...frame, payload: pair.guest.open(frame.payload).message } : frame;
    },
  };
}

// For unit tests that call room.receive() with plaintext guest payloads:
// seal them with a per-guest session so the host's real open() path runs.
// Plaintext join-requests are completed as if the sealed handshake succeeded.
export function sealIncoming(room, { displayName = value => value, recoveryHash = () => true } = {}) {
  const pairs = new Map();
  const receive = room.receive.bind(room);
  const pairFor = guestId => {
    const entry = room.guests.get(guestId);
    let pair = pairs.get(guestId);
    if (!pair || (entry && entry.session !== pair.host)) {
      pair = pairSessions({ key: room.e2eeKey, roomId: room.roomId, guestId });
      pairs.set(guestId, pair);
      if (entry) entry.session = pair.host;
    }
    return pair;
  };
  room.receive = message => {
    if (message?.type === 'join-request' && message.e2ee !== true && !room.restartJoins) {
      if (typeof message.guestId !== 'string' || !displayName(message.name) || room.closed || room.state !== 'online') return;
      const pair = pairSessions({ key: room.e2eeKey, roomId: room.roomId, guestId: message.guestId });
      pairs.set(message.guestId, pair);
      try {
        return room.join({ guestId: message.guestId, name: displayName(message.name), session: pair.host,
          resumeHash: recoveryHash(message.resumeHash) ? message.resumeHash : undefined });
      } catch { return room.recoveryAuthorizationFailed(); }
    }
    if (message?.type === 'guest-message' && message.payload?.type !== 'sealed' && message.payload?.type !== 'hello'
      && message.importRequestId === undefined && room.guests.has(message.guestId)) {
      const pair = pairFor(message.guestId);
      message = { ...message, payload: pair.guest.seal(message.payload, message.payload?.type === 'upload-chunk' ? 'upload' : 'default') };
    }
    return receive(message);
  };
  return {
    pairs,
    open(frame) {
      if (frame?.type !== 'deliver' || frame.payload?.type !== 'sealed') return frame;
      const pair = pairs.get(frame.guestId);
      return pair ? { ...frame, payload: pair.guest.open(frame.payload).message } : frame;
    },
  };
}
