// Checking another person's keys (format §4): the log chain, each bundle's
// `self` and `prev` signatures, each active device's cert, and that the
// newest bundle and the devices match the log. Removed devices are kept apart,
// with when they were removed, so chat can still check what they signed
// before. The answer says which keys can be used and whether anything didn't
// add up. A log can be checked whole, or as the entries after a head this
// device verified before (with that head's facts).
import { b64u, fromB64u } from '../crypto/bytes';
import { sha256 } from '../crypto/hash';
import { hverify, type SignPublic } from '../crypto/sign';
import type { LogEntry, PersonAnswer, PersonDevice } from '../api';
import type { Bundle, DeviceRecord, SignedBundle } from '../types';
import { checkChain, factKey, factsOf, logBody, newestFact, type LogFacts, type LogHead } from './log';

export interface VerifiedDevice {
  readonly record: DeviceRecord;
  readonly ed: Uint8Array;
}

export interface RemovedDevice extends VerifiedDevice {
  /** When it was removed: the key log's device-remove entry, else the server's removedAt; 0 when neither says. */
  readonly removedAt: number;
}

export interface VerifiedPerson {
  readonly user: string;
  readonly state: 'on' | 'off';
  /** The bundles of the current chain, oldest first. */
  readonly bundles: readonly Bundle[];
  readonly newest: Bundle | null;
  /**
   * Where the current chain starts: generation 1, or the newest generation
   * without a valid `prev` (a reset). Safety numbers and pins use it.
   */
  readonly identity: Bundle | null;
  readonly devices: ReadonlyMap<string, VerifiedDevice>;
  /** Removed devices whose cert still checks against the current chain (older ones can't be checked). */
  readonly removed: ReadonlyMap<string, RemovedDevice>;
  readonly logHash: string;
  readonly logSeq: number;
  /** The verified log, boiled down (kept in the pin so the next check needs only newer entries). */
  readonly facts: LogFacts;
  /** The entries checked this time (all of them, or those after `from`). */
  readonly entries: readonly LogEntry[];
  /** The head this check continued from, or null when it checked the log from the start. */
  readonly from: LogHead | null;
  /** Something didn't add up: the log, a signature or a cert. Keys are then not used. */
  readonly broken: string | null;
  /** A generation was not signed by the one before (a reset inside the served chain). */
  readonly resetInChain: boolean;
}

export const signPub = (bundle: Bundle): SignPublic => ({ ed: fromB64u(bundle.ed), pq: fromB64u(bundle.pq) });

/** Identity material for pins: Ed25519 key and SHA-256 of the ML-DSA key. */
export function identityPin(bundle: Bundle): { ed: string; pqHash: string } {
  return { ed: bundle.ed, pqHash: b64u(sha256(fromB64u(bundle.pq))) };
}

const BUNDLE_KINDS = ['account', 'rotate', 'reset'];

function bundleOk(signed: SignedBundle, user: string): boolean {
  const b = signed?.bundle;
  if (!b || b.v !== 1 || b.user !== user || !Number.isSafeInteger(b.gen) || b.gen < 1) return false;
  try {
    if (fromB64u(b.enc).length !== 1216 || fromB64u(b.ed).length !== 32 || fromB64u(b.pq).length !== 1952) return false;
  } catch {
    return false;
  }
  return hverify(signPub(b), 'bundle', b, signed.self);
}

/** Bundles in order, every one self-signed; the chain start is the last one whose `prev` fails. */
function checkBundles(user: string, served: readonly SignedBundle[]) {
  const sorted = [...served].sort((a, b) => a.bundle.gen - b.bundle.gen);
  let identity: Bundle | null = null;
  let resetInChain = false;
  for (let i = 0; i < sorted.length; i++) {
    const signed = sorted[i]!;
    if (!bundleOk(signed, user)) return { broken: `bundle ${signed?.bundle?.gen} not self-signed`, bundles: [], identity: null, resetInChain };
    const before = sorted[i - 1];
    if (i > 0 && signed.bundle.gen !== before!.bundle.gen + 1) return { broken: 'bundle generations skip', bundles: [], identity: null, resetInChain };
    const chained = before !== undefined && hverify(signPub(before.bundle), 'bundle-next', signed.bundle, signed.prev);
    if (!chained) {
      if (i > 0) resetInChain = true;
      identity = signed.bundle;
    }
  }
  if (sorted.length && sorted[0]!.bundle.gen !== 1) return { broken: 'bundles do not start at generation 1', bundles: [], identity: null, resetInChain };
  const start = identity ? sorted.findIndex((s) => s.bundle === identity) : 0;
  return { broken: null, bundles: sorted.slice(start).map((s) => s.bundle), identity, resetInChain };
}

/** The log's say on a body: matches the plain object or the signed envelope (both are accepted). */
function bodyMatches(body: string, plain: unknown, envelope?: unknown): boolean {
  if (body === logBody(plain)) return true;
  return envelope !== undefined && body === logBody(envelope);
}

/**
 * A removed device worth keeping: certified by the current chain and added in
 * the log. It is removed as of the earlier of the log's device-remove entry
 * and the server's removedAt (a server can't make it live longer than the log says).
 */
function removedDevice(device: PersonDevice, bundles: readonly Bundle[], facts: LogFacts): RemovedDevice | null {
  const record = device.record;
  if (!bundles.some((bundle) => hverify(signPub(bundle), 'device', record, device.cert))) return null;
  const added = facts[factKey('device-add', record.id)];
  if (!added || !bodyMatches(added.body, record)) return null;
  const removedFact = facts[factKey('device-remove', record.id)];
  const logged = removedFact && removedFact.seq > added.seq ? removedFact : undefined;
  const times = [logged?.at, device.removedAt].filter((t): t is number => typeof t === 'number' && Number.isSafeInteger(t));
  return { record, ed: fromB64u(record.ed), removedAt: times.length ? Math.min(...times) : 0 };
}

/** Active devices (certified, added and not removed in the log) and removed ones, or what broke. */
type DeviceCheck = { readonly broken: string } | { readonly active: Map<string, VerifiedDevice>; readonly removed: Map<string, RemovedDevice> };

function checkDevices(user: string, served: readonly PersonDevice[], bundles: readonly Bundle[], facts: LogFacts): DeviceCheck {
  const active = new Map<string, VerifiedDevice>();
  const removed = new Map<string, RemovedDevice>();
  for (const device of served) {
    const record = device?.record;
    if (!record || record.user !== user) return { broken: 'device of someone else' };
    if (device.state === 'removed') {
      const gone = removedDevice(device, bundles, facts);
      if (gone) removed.set(record.id, gone);
      continue;
    }
    if (!bundles.some((bundle) => hverify(signPub(bundle), 'device', record, device.cert))) return { broken: `device ${record.id} cert invalid` };
    const added = facts[factKey('device-add', record.id)];
    const dropped = facts[factKey('device-remove', record.id)];
    if (!added || !bodyMatches(added.body, record) || (dropped && dropped.seq > added.seq)) return { broken: `device ${record.id} not in the log` };
    active.set(record.id, { record, ed: fromB64u(record.ed) });
  }
  return { active, removed };
}

/** What a check continues from: a head verified before and that log's facts. */
export interface VerifiedBase {
  readonly head: LogHead;
  readonly facts: LogFacts;
}

/**
 * Check `answer`. Its log is the whole log (from the start), or, with `base`,
 * the entries after `base.head`, which must chain on from it.
 */
export function verifyPerson(answer: PersonAnswer, base?: VerifiedBase): VerifiedPerson {
  const user = answer.user;
  const from = base?.head ?? null;
  const empty = { user, state: answer.state, bundles: [], newest: null, identity: null, devices: new Map(), removed: new Map(), logHash: '', logSeq: 0, facts: {}, entries: [], from, resetInChain: false };
  if (answer.state !== 'on') return { ...empty, state: 'off', broken: null };
  const chain = checkChain(user, answer.log, from ?? undefined);
  if (!chain.ok) return { ...empty, broken: chain.reason ?? 'log' };
  const last = chain.entries[chain.entries.length - 1];
  const facts = factsOf(chain.entries, base?.facts);
  const logged = { logHash: last?.hash ?? from?.hash ?? '', logSeq: last?.seq ?? from?.seq ?? 0, facts, entries: chain.entries, from };
  const served = answer.bundles ?? [];
  const checked = checkBundles(user, served);
  if (checked.broken || !checked.bundles.length) return { ...empty, ...logged, broken: checked.broken ?? 'no bundles' };
  const newest = checked.bundles[checked.bundles.length - 1]!;
  const envelope = served.find((s) => s.bundle.gen === newest.gen);
  // The newest bundle the log names must be the newest one served (no older keys passed off as current).
  const named = newestFact(facts, BUNDLE_KINDS);
  if (!named || named.subject !== String(newest.gen) || !bodyMatches(named.body, newest, envelope)) return { ...empty, ...logged, broken: 'newest bundle not in the log' };

  const devices = checkDevices(user, answer.devices ?? [], checked.bundles, facts);
  if ('broken' in devices) return { ...empty, ...logged, broken: devices.broken };
  return {
    user,
    state: 'on',
    bundles: checked.bundles,
    newest,
    identity: checked.identity,
    devices: devices.active,
    removed: devices.removed,
    ...logged,
    broken: null,
    resetInChain: checked.resetInChain,
  };
}
