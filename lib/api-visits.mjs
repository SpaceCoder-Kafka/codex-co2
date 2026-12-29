import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { apiFailure } from './share-api-access.mjs';

export const CLAIM_MS = 2 * 60_000;
export const IDLE_MS = 30 * 60_000;
const valid = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
const digest = token => createHash('sha256').update(token).digest('base64url');

// This state lives only on the host and only as long as a single LAN room.
// Nothing here can grant recovery, be inherited or admit an Agent client.
export class ApiVisits {
  constructor(room) {
    this.room = room;
    this.grants = new Map();
    this.lastActivity = Date.now();
    this.refresh = this.refresh.bind(this);
    room.on('change', this.refresh);
    this.refresh();
  }

  issue(access) {
    this.refresh();
    if (this.room.closed || this.room.state !== 'online' || this.room.expired()) throw apiFailure('INVITE_UNAVAILABLE');
    if (this.grants.size >= 512) throw apiFailure('TOO_MANY_REQUESTS');
    const token = randomBytes(32).toString('base64url');
    this.grants.set(digest(token), { ...access, expiresAt: Date.now() + CLAIM_MS });
    this.refresh();
    return token;
  }

  // Called synchronously after authenticating the sealed identity, with a
  // free visitor slot. The tab proof is never sent in the relay's join frame.
  claim(token, proof) {
    if (!valid(token) || !valid(proof)) return null;
    this.refresh();
    const grant = this.grants.get(digest(token));
    if (!grant || this.room.closed) return null;
    const hash = digest(token + '.' + proof);
    if (grant.hash) {
      if (grant.hash !== hash || this.connected(grant)) return null;
    } else {
      if (grant.expiresAt <= Date.now()) return null;
      grant.hash = hash;
      grant.participantId = randomUUID();
    }
    return { participantId: grant.participantId, hash };
  }

  connected(grant) {
    return [...this.room.guests.values()].some(guest => guest.participantId === grant.participantId);
  }

  forget(hash) {
    for (const [ticket, grant] of this.grants) if (grant.hash === hash) this.grants.delete(ticket);
  }

  revokeUnless(allowed) {
    for (const [ticket, grant] of this.grants) {
      if (allowed(grant)) continue;
      this.grants.delete(ticket);
      if (!grant.hash) this.lastActivity = Date.now();
      else for (const guest of this.room.guests.values()) {
        if (guest.participantId === grant.participantId) this.room.removeGuest(guest.id, true, { forget: false });
      }
    }
    this.refresh();
  }

  refresh() {
    clearTimeout(this.timer);
    const room = this.room;
    if (room.closed) {
      room.off('change', this.refresh);
      this.grants.clear();
      return;
    }
    const now = Date.now();
    const busy = room.guests.size > 0 || room.approvalPending || room.thread?.snapshot?.status === 'running'
      || [...room.proposals.values()].some(p => p.status === 'processing' || p.status === 'pending');
    if (busy || this.busy) this.lastActivity = now;
    this.busy = busy;
    let next = Infinity, pending = false;
    for (const [ticket, grant] of this.grants) {
      if (grant.hash) {
        if (this.connected(grant)) delete grant.left;
        else {
          grant.left ??= now;
          if (grant.left + IDLE_MS <= now) this.grants.delete(ticket);
          else next = Math.min(next, grant.left + IDLE_MS);
        }
      } else if (grant.expiresAt <= now) {
        this.grants.delete(ticket);
        this.lastActivity = Math.max(this.lastActivity, grant.expiresAt);
      } else {
        pending = true;
        next = Math.min(next, grant.expiresAt);
      }
    }
    if (!busy && !pending) next = Math.min(next, this.lastActivity + IDLE_MS);
    if (next <= now) { room.close({ reason: 'expired' }); return; }
    if (Number.isFinite(next)) this.timer = setTimeout(this.refresh, next - now).unref();
  }
}
