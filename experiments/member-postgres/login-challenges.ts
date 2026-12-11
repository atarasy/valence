import { randomBytes, randomUUID } from 'node:crypto';
import type { Store } from '../../engine/src/common/store.ts';
import { loginChallengeNamespace } from './store.ts';

export type LoginChallenge = { id: string; challenge: string; expires: number };
const perPeer = 4;

export function beginLogin(store: Store, peer: string, rpID: string, at: number, lifetime: number, maximumPeers: number) {
  const expires = at + lifetime;
  if (!Number.isSafeInteger(expires)) throw new Error('Invalid login expiry');
  const rows = store.map<LoginChallenge[]>(loginChallengeNamespace);
  for (const [key, held] of rows) {
    const live = held.filter(flow => flow.expires > at);
    if (!live.length) rows.delete(key);
    else if (live.length !== held.length) rows.set(key, live);
  }
  const outstanding = rows.get(peer);
  if (outstanding ? outstanding.length >= perPeer : rows.size >= maximumPeers) return;

  const flow = { id: randomUUID(), challenge: randomBytes(32).toString('base64url'), expires };
  rows.set(peer, [...(outstanding ?? []), flow]);
  return {
    id: flow.id, expiresAt: flow.expires,
    publicKey: { challenge: flow.challenge, rpId: rpID, timeout: lifetime, userVerification: 'required' as const, allowCredentials: [] },
  };
}

export function takeLoginChallenge(store: Store, id: string, at: number): LoginChallenge | undefined {
  const rows = store.map<LoginChallenge[]>(loginChallengeNamespace);
  for (const [peer, held] of rows) {
    const flow = held.find(challenge => challenge.id === id);
    if (!flow) continue;
    const remaining = held.filter(challenge => challenge.id !== id && challenge.expires > at);
    if (remaining.length) rows.set(peer, remaining);
    else rows.delete(peer);
    return flow.expires > at ? flow : undefined;
  }
}
