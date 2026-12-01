import { createHash } from 'node:crypto';
import type { ReturnTypeMemberRuntime } from './runtime.ts';
import { records } from './records.ts';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const base64url = /^[A-Za-z0-9_-]+$/;
const maximumRevision = 9_007_199_254_740_991;
// Base64 plus the fixed JSON envelope stays below the member HTTP profile's 20 KiB floor.
const maximumCiphertextBytes = 12_288;
export const privateNodeLimits = Object.freeze({ householdRecords: 64, householdIdentifiers: 192, householdBytes: 512 * 1024, deploymentRecords: 1000, deploymentBytes: 4 * 1024 * 1024 });
export const privateNodeRetirements = 'private_node_retirements';

export type PrivateNodeEnvelope = { profile: 'atarasy.private-node-record.1'; nonce: string; ciphertext: string };
export type PrivateNodeRecord = { id: string; revision: number; updatedAt: number; envelope: PrivateNodeEnvelope };
type Envelope = PrivateNodeEnvelope;
type Stored = Envelope & { owner: string; id: string; revision: number; updatedAt: number };

export class PrivateNodeError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function unavailable(): never { throw new PrivateNodeError(404, 'private_record_unavailable'); }
function invalid(): never { throw new PrivateNodeError(400, 'invalid_private_record'); }
function conflict(): never { throw new PrivateNodeError(409, 'private_record_conflict'); }
const recordBytes = (row: Stored) => Buffer.byteLength(JSON.stringify(row));
// Exported for §14.3: leave sweeps `private_node_records` by this same digest,
// rather than opening a second copy of this map (a Postgres map may be opened
// only once per transaction; see `records.ts` and `store.ts`).
export function owner(household: string) {
  return createHash('sha256').update(JSON.stringify(['atarasy.private-node-owner.1', household])).digest('hex');
}
function storageKey(ownerDigest: string, id: string) { return `${ownerDigest}:${id}`; }
function decodedLength(value: string) {
  if (!base64url.test(value) || value.includes('=') || value.length % 4 === 1) invalid();
  return Buffer.from(value, 'base64url').byteLength;
}
function envelope(value: unknown): Envelope {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'ciphertext,nonce,profile') invalid();
  const candidate = value as Record<string, unknown>;
  if (candidate.profile !== 'atarasy.private-node-record.1' || typeof candidate.nonce !== 'string' || decodedLength(candidate.nonce) !== 12 || typeof candidate.ciphertext !== 'string') invalid();
  const bytes = decodedLength(candidate.ciphertext);
  // AES-GCM ciphertext includes a 16-byte authentication tag. Empty plaintext is not a useful node record.
  if (bytes <= 16 || bytes > maximumCiphertextBytes + 16) invalid();
  return { profile: candidate.profile, nonce: candidate.nonce, ciphertext: candidate.ciphertext };
}
function view(row: Stored) {
  return { id: row.id, revision: row.revision, updatedAt: row.updatedAt, envelope: { profile: row.profile, nonce: row.nonce, ciphertext: row.ciphertext } };
}
function importedRecord(value: unknown): PrivateNodeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'envelope,id,revision,updatedAt') invalid();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !uuid.test(row.id) || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision > maximumRevision || typeof row.updatedAt !== 'number' || !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0) invalid();
  return { id: row.id, revision: row.revision, updatedAt: row.updatedAt, envelope: envelope(row.envelope) };
}

export function openPrivateNode(r: ReturnTypeMemberRuntime) {
  const rows = records<Stored>(r.path, 'private_node_records');
  const retired = records<Record<string, number>>(r.path, privateNodeRetirements);
  function principal(token: string) {
    const session = r.authority.sessionPrincipal(token);
    if (!session) unavailable();
    return session;
  }
  function owned(token: string, id: string) {
    if (!uuid.test(id)) unavailable();
    const session = principal(token), expectedOwner = owner(session.household), row = rows.get(storageKey(expectedOwner, id));
    if (!row || row.owner !== expectedOwner || row.id !== id) unavailable();
    return row;
  }
  function checkCapacity(ownerDigest: string, incoming: readonly Stored[], replaced?: Stored | null) {
    const recordsAdded = incoming.length - (replaced ? 1 : 0);
    const bytesAdded = incoming.reduce((bytes, row) => bytes + recordBytes(row), 0) - (replaced ? recordBytes(replaced) : 0);
    let allRecords = 0, allBytes = 0, householdRecords = 0, householdBytes = 0;
    rows.each(row => {
      const bytes = recordBytes(row);
      allRecords++;
      allBytes += bytes;
      if (row.owner === ownerDigest) {
        householdRecords++;
        householdBytes += bytes;
      }
    });
    // Older deployments can reduce usage even if the existing store exceeds a new quota.
    const householdIDs = householdRecords + Object.keys(retired.get(ownerDigest) ?? {}).length;
    if ((recordsAdded > 0 && (allRecords + recordsAdded > privateNodeLimits.deploymentRecords || householdRecords + recordsAdded > privateNodeLimits.householdRecords || householdIDs + recordsAdded > privateNodeLimits.householdIdentifiers)) ||
        (bytesAdded > 0 && (allBytes + bytesAdded > privateNodeLimits.deploymentBytes || householdBytes + bytesAdded > privateNodeLimits.householdBytes))) {
      throw new PrivateNodeError(409, 'private_record_quota');
    }
  }
  return {
    list(token: string) {
      const session = principal(token), expected = owner(session.household), found: ReturnType<typeof view>[] = [];
      rows.each(row => { if (row.owner === expected) found.push(view(row)); });
      found.sort((a, b) => a.id.localeCompare(b.id));
      if (found.length > 10_000) throw new PrivateNodeError(503, 'private_node_limit');
      return { profile: 'atarasy.private-node-index.1' as const, checkedAt: r.now(), records: found };
    },
    read(token: string, id: string) { return view(owned(token, id)); },
    write(token: string, id: string, expectedRevision: unknown, supplied: unknown) {
      if (!uuid.test(id) || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision > maximumRevision) invalid();
      const session = principal(token), expectedOwner = owner(session.household), key = storageKey(expectedOwner, id), current = rows.get(key), value = envelope(supplied);
      if (Object.hasOwn(retired.get(expectedOwner) ?? {}, id)) conflict();
      if (current && (current.owner !== expectedOwner || current.id !== id)) unavailable();
      if ((current?.revision ?? 0) !== expectedRevision || expectedRevision === maximumRevision) conflict();
      const row: Stored = { owner: expectedOwner, id, revision: expectedRevision + 1, updatedAt: r.now(), ...value };
      checkCapacity(expectedOwner, [row], current);
      rows.put(key, row);
      return view(row);
    },
    remove(token: string, id: string, expectedRevision: unknown) {
      if (!uuid.test(id) || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) invalid();
      const expectedOwner = owner(principal(token).household), removals = retired.get(expectedOwner) ?? {};
      if (removals[id] === expectedRevision) return;
      const key = storageKey(expectedOwner, id), row = rows.get(key);
      if (!row || row.owner !== expectedOwner || row.id !== id) unavailable();
      if (row.revision !== expectedRevision) conflict();
      // Keep only the revision so a delayed write or retry cannot resurrect a deleted record.
      retired.put(expectedOwner, { ...removals, [id]: expectedRevision });
      rows.delete(key);
    },
    importRows(token: string, supplied: unknown) {
      const session = principal(token);
      if (!Array.isArray(supplied) || supplied.length > 10_000) invalid();
      const incoming = supplied.map(importedRecord);
      if (incoming.map(row => row.id).join(',') !== incoming.map(row => row.id).sort().join(',') || new Set(incoming.map(row => row.id)).size !== incoming.length) invalid();
      const expectedOwner = owner(session.household), held: PrivateNodeRecord[] = [];
      const removals = retired.get(expectedOwner) ?? {};
      if (incoming.some(row => Object.hasOwn(removals, row.id))) conflict();
      rows.each(row => { if (row.owner === expectedOwner) held.push(view(row)); }); held.sort((a, b) => a.id.localeCompare(b.id));
      if (held.length) {
        if (JSON.stringify(held) !== JSON.stringify(incoming)) conflict();
        return { imported: held.length, records: held };
      }
      const additions = incoming.map(({ envelope, ...fields }) => ({ owner: expectedOwner, ...fields, ...envelope }));
      checkCapacity(expectedOwner, additions);
      for (const row of additions) rows.insert(storageKey(expectedOwner, row.id), row);
      return { imported: incoming.length, records: incoming };
    },
  };
}
