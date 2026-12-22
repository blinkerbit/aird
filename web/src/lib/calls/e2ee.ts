// End-to-end call media with LiveKit (docs/build-notes/e2ee-built-H.md, docs/e2ee-format.md §10).
//
// The kept call engine (aird/static/js/chat-calls.js) comes here only when the
// server's token answer says the call is end-to-end (`e2ee`), which it says only
// while the `e2ee` flag is on. With the flag off nothing here loads or runs.
//
// The key rule, the same on the web and on Android:
//   callKey   = hkdf(sub(K_e, 'call'), '', L('call|' + room))   (lib/e2ee space(id).callKey)
//   key text  = b64u(callKey), 43 characters, given to LiveKit as a STRING.
//               Both SDKs turn a string into the frame key with PBKDF2-SHA-256
//               (100 000 rounds, salt "LKFrameEncryptionKey", AES-GCM 128). The
//               web SDK would use HKDF for raw bytes, which Android lacks.
//   key index = epoch % 16, in LiveKit's default ring of 16 keys on both sides.
// Everyone sends with the newest epoch's key. When a newer epoch appears during
// the call (someone left the chat or meeting), its key goes in at its own index
// and becomes the one this device sends with; the older one stays RETIRE_MS for
// frames still on their way, then its slot is overwritten with a random key, so
// someone who kept only the old key stops being seen and heard.
//
// A guest who joins a meeting by link brings the call key in the link's
// fragment (#ck=<key text>&ce=<epoch>), which never reaches the server.
import type * as E2EELib from '@lib/e2ee';
import { b64u, fromB64u } from '@lib/e2ee/crypto/bytes';
import type { CallE2EE, CallE2EEOpenArgs, CallE2EEProblem, CallTrouble } from './types';

/** LiveKit's default key ring (web and Android); the key index is epoch % KEYRING_SIZE. */
export const KEYRING_SIZE = 16;
/** How often a call looks for a newer epoch. */
export const WATCH_MS = 20_000;
/** At most one extra look per this long after frames fail to open. */
export const HEAL_MS = 5_000;
/** How long an older epoch's key still opens frames after a newer one is in use. */
export const RETIRE_MS = 30_000;
/** How long LiveKit's worker may take to answer. */
export const WORKER_READY_MS = 8_000;
/** How long to wait for this page's keys to start (the keys section's always-on part starts them). */
const SETTLE_MS = 8_000;
/** The vendored worker (aird/static/js/vendor), from the same livekit-client as the bundle. */
export const WORKER_PATH = '/static/js/vendor/livekit-client.e2ee.worker.js';

export class CallE2EEError extends Error {
  readonly problem: CallE2EEProblem;

  constructor(problem: CallE2EEProblem) {
    super(`call e2ee: ${problem}`);
    this.name = 'CallE2EEError';
    this.problem = problem;
  }
}

// ---- the key rule -----------------------------------------------------------------

/** The key index for an epoch (1 or more): epoch % 16. */
export function keyIndexFor(epoch: number): number {
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError(`call e2ee: no key index for epoch ${epoch}`);
  return epoch % KEYRING_SIZE;
}

/** What LiveKit is given: b64u of the 32-byte call key, as a string. */
export function keyText(callKey: Uint8Array): string {
  if (callKey.length !== 32) throw new RangeError('call e2ee: a call key is 32 bytes');
  return b64u(callKey);
}

/** A meeting's call key from a link: the key text and its epoch. */
export interface GuestKey {
  readonly key: string;
  readonly epoch: number;
}

/** The fragment for a guest link, without '#': `ck=<key text>&ce=<epoch>`. */
export function callFragment(callKey: Uint8Array, epoch: number): string {
  keyIndexFor(epoch);
  return `ck=${keyText(callKey)}&ce=${epoch}`;
}

const EPOCH = /^[1-9]\d{0,8}$/;

/** The call key in a location.hash (`#ck=…&ce=…`, other parts allowed), or null. */
export function parseCallFragment(hash: string | null | undefined): GuestKey | null {
  const text = String(hash ?? '').replace(/^#/, '');
  if (!text.includes('ck=')) return null;
  const params = new URLSearchParams(text);
  const key = params.get('ck') ?? '';
  const epoch = params.get('ce') ?? '';
  if (!EPOCH.test(epoch)) return null;
  try {
    // Strict: exactly 32 bytes, written the one canonical way.
    if (b64u(fromB64u(key, 32)) !== key) return null;
  } catch {
    return null;
  }
  return { key, epoch: Number(epoch) };
}

const guestKeys = new Map<string, GuestKey>();

/** Keep a link's call key for this tab (by space: meet:<id>), so Join works again after leaving. */
export function rememberGuestKey(space: string, key: GuestKey): void {
  guestKeys.set(space, key);
}

export function guestKeyFor(space: string): GuestKey | null {
  return guestKeys.get(space) ?? null;
}

/** Tests: forget links' keys. */
export function forgetGuestKeys(): void {
  guestKeys.clear();
}

/** Whether this browser can transform media frames, as LiveKit's isE2EESupported() checks. */
export function mediaEncryptionSupported(scope: unknown = globalThis): boolean {
  const w = scope as { RTCRtpScriptTransform?: unknown; RTCRtpSender?: { prototype?: { createEncodedStreams?: unknown } } };
  return typeof w.RTCRtpScriptTransform !== 'undefined' || typeof w.RTCRtpSender?.prototype?.createEncodedStreams !== 'undefined';
}

// ---- where member keys come from ------------------------------------------------------

/** The part of a lib/e2ee space handle a call uses. */
export interface CallSpace {
  stale(): void;
  callKey(room: string, epoch?: number): Promise<Uint8Array>;
  readonly epoch: number;
  /** What this device knows of the space (lib/e2ee's status signal). */
  readonly status?: { readonly value: { readonly e2e: boolean } };
  refresh?(): Promise<void>;
}

export interface CallKeySource {
  space(id: string): CallSpace;
}

/**
 * This device's keys, or null when it holds none. `waitMs`: how long to wait for
 * lib/e2ee to start (it stays 'disabled' until the shell has configured and started
 * it, which is still going on right after the page loads); `onTimeout` runs when
 * that wait ran out.
 */
export type CallKeyLoader = (waitMs?: number, onTimeout?: () => void) => Promise<CallKeySource | null>;

/** True once lib/e2ee's state leaves 'disabled' (it has started), false when `ms` ran out first. */
function settle(lib: typeof E2EELib, ms: number): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let stop: (() => void) | null = null;
    const finish = (started: boolean) => {
      clearTimeout(timer);
      // subscribe() calls back at once; stop on the next turn.
      queueMicrotask(() => stop?.());
      done(started);
    };
    const timer = setTimeout(() => finish(false), ms);
    stop = lib.e2ee.state.subscribe((state) => {
      if (state !== 'disabled') finish(true);
    });
  });
}

/** lib/e2ee while this device holds keys ('on'), else null. Loaded only when a call is end-to-end. */
async function libKeys(waitMs: number = SETTLE_MS, onTimeout?: () => void): Promise<CallKeySource | null> {
  let lib: typeof E2EELib;
  try {
    lib = await import('@lib/e2ee');
  } catch {
    return null;
  }
  if (lib.e2ee.state.value === 'disabled' && !(await settle(lib, waitMs))) onTimeout?.();
  if (lib.e2ee.state.value !== 'on') return null;
  return { space: (id) => lib.space(id) };
}

let loadKeys: CallKeyLoader = libKeys;

/** Tests: where member keys come from (null: lib/e2ee again). */
export function setCallKeyLoader(next: CallKeyLoader | null): void {
  loadKeys = next ?? libKeys;
}

/** A room name no call has: deriving a key for it proves this device holds the space's newest key. */
const PROBE_ROOM = 'aird-probe';

/**
 * '' when this device can join an end-to-end call in `space`, or why it can't.
 * Asked before the server rings anyone, so a device that holds keys but not this
 * space's (not granted yet) says 'no_key' here rather than after ringing.
 */
export async function canJoinCall(space: string): Promise<CallE2EEProblem | ''> {
  if (!mediaEncryptionSupported()) return 'unsupported';
  if (guestKeyFor(space)) return '';
  const source = await loadKeys();
  if (!source) return 'no_key';
  try {
    const handle = source.space(space);
    handle.stale();
    (await handle.callKey(PROBE_ROOM)).fill(0);
    return '';
  } catch {
    return 'no_key';
  }
}

/** How long the downgrade check waits for the space's state. */
export const EXPECT_MS = 3_000;
/** How long the downgrade check waits for lib/e2ee to start (a call answered right after the page loads). */
export const EXPECT_START_MS = 5_000;

export interface ExpectOptions {
  /** The e2ee flag, as the app knows it from /api/me at startup. Off: false at once. */
  readonly flagOn: boolean;
}

/**
 * Whether this device knows `space` is end-to-end, so a token answer without
 * `e2ee` is a downgrade: a call key from a link for it, or lib/e2ee's state of the
 * space (end-to-end never goes back to plain, so a known 'e2e' needs no new look).
 *
 * With the flag on it first waits (up to EXPECT_START_MS) for lib/e2ee to start:
 * a call answered from its notification comes right after the page loads, before
 * the keys are open. False only once lib/e2ee has started without keys on this
 * device, when the wait ran out (logged), or when the space's state can't be read.
 */
export async function expectsE2EE(space: string, options: ExpectOptions): Promise<boolean> {
  if (guestKeyFor(space)) return true;
  if (!options.flagOn) return false;
  const source = await loadKeys(EXPECT_START_MS, () => {
    console.warn('aird calls: end-to-end keys did not start in time; cannot tell whether this call should be encrypted', space);
  });
  if (!source) return false;
  try {
    const handle = source.space(space);
    // Read afresh each time: refresh() changes the status.
    const knownE2E = (): boolean => handle.status?.value.e2e === true;
    if (knownE2E()) return true;
    if (handle.refresh) await within(handle.refresh(), EXPECT_MS);
    return knownE2E();
  } catch {
    return false;
  }
}

// ---- LiveKit ---------------------------------------------------------------------------

/** The parts of the vendored livekit-client a call's encryption uses. */
interface LiveKitE2EE {
  readonly BaseKeyProvider: new (options: Record<string, unknown>) => ProviderBase;
  readonly KeyProviderEvent: { readonly SetKey: string };
  readonly RoomEvent: { readonly EncryptionError: string };
  isE2EESupported(): boolean;
  createKeyMaterialFromString(text: string): Promise<CryptoKey>;
  readonly version?: string;
}

interface ProviderBase {
  emit(event: string, ...args: unknown[]): boolean;
}

interface ParticipantLike {
  readonly identity?: string;
  readonly isLocal?: boolean;
}

type EncryptionErrorListener = (error: unknown, participant?: ParticipantLike) => void;

interface RoomE2EE {
  setE2EEEnabled(on: boolean): Promise<void>;
  on(event: string, listener: EncryptionErrorListener): unknown;
  off?(event: string, listener: EncryptionErrorListener): unknown;
}

/** The ring this device keeps: one shared key per index. */
export interface CallKeyRing {
  put(material: CryptoKey, index: number, current: boolean): void;
  readonly current: number;
  indexes(): readonly number[];
}

interface HeldKey {
  readonly key: CryptoKey;
  readonly keyIndex: number;
}

/**
 * A shared-key provider (like LiveKit's ExternalE2EEKeyProvider, which can't take
 * a key index): every participant uses the same keys; no automatic ratchet, and
 * frames that don't open never mark a key bad.
 */
export function makeKeyRing(lk: LiveKitE2EE): ProviderBase & CallKeyRing {
  const Base = lk.BaseKeyProvider;
  class CallKeyProvider extends Base implements CallKeyRing {
    readonly #held = new Map<number, HeldKey>();
    #current = 0;

    constructor() {
      super({ sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1, keyringSize: KEYRING_SIZE });
    }

    get current(): number {
      return this.#current;
    }

    indexes(): readonly number[] {
      return [...this.#held.keys()];
    }

    /** LiveKit posts these to its worker when it starts and after every reconnect. */
    getKeys(): HeldKey[] {
      return [...this.#held.values()];
    }

    /** …marking this one as the key to send with. */
    getLatestManuallySetKeyIndex(): number {
      return this.#current;
    }

    put(material: CryptoKey, index: number, current: boolean): void {
      const info: HeldKey = { key: material, keyIndex: index };
      this.#held.set(index, info);
      if (current) this.#current = index;
      this.emit(lk.KeyProviderEvent.SetKey, info, current);
    }
  }
  return new CallKeyProvider();
}

export function workerUrl(version: string | undefined): string {
  return `${WORKER_PATH}?v=${encodeURIComponent(version || 'livekit')}`;
}

/** Resolves on the worker's first 'initAck' (LiveKit posts 'init' when the Room is made). */
function workerAnswer(worker: Worker): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stop = () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
    const onMessage = (event: MessageEvent) => {
      if ((event.data as { kind?: unknown } | null)?.kind !== 'initAck') return;
      stop();
      resolve();
    };
    const onError = () => {
      stop();
      reject(new CallE2EEError('worker'));
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
  });
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CallE2EEError('worker')), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new CallE2EEError('worker'));
      },
    );
  });
}

function randomText(): string {
  return b64u(crypto.getRandomValues(new Uint8Array(32)));
}

/** Test seams; the engine passes only CallE2EEOpenArgs. */
export interface OpenOptions extends CallE2EEOpenArgs {
  readonly keys?: CallKeyLoader;
  /** undefined: the key this tab kept from the link (guestKeyFor). */
  readonly guest?: GuestKey | null;
  readonly worker?: () => Worker;
}

interface Found {
  readonly epoch: number;
  readonly text: string;
  readonly source: CallSpace | null;
}

async function memberKey(keys: CallKeyLoader, space: string, room: string): Promise<Found | null> {
  const source = await keys();
  if (!source) return null;
  try {
    const handle = source.space(space);
    handle.stale();
    // The newest epoch (rotating first when the server asks), then its key.
    await handle.callKey(room);
    const epoch = handle.epoch;
    if (epoch < 1) return null;
    const raw = await handle.callKey(room, epoch);
    const text = keyText(raw);
    raw.fill(0);
    return { epoch, text, source: handle };
  } catch {
    // Not this device's to open (not a member yet, no grant): a link may still have the key.
    return null;
  }
}

function linkKey(options: OpenOptions): Found {
  const link = options.guest === undefined ? guestKeyFor(options.space) : options.guest;
  if (!link) throw new CallE2EEError('no_key');
  if (options.serverEpoch !== undefined && options.serverEpoch > link.epoch) throw new CallE2EEError('stale_link');
  return { epoch: link.epoch, text: link.key, source: null };
}

/**
 * Everything a call needs to be end-to-end: the Room's `encryption` options, then
 * start(room) before connect(). Rejects with CallE2EEError: 'unsupported', 'no_key',
 * 'stale_link'.
 */
export async function openCallE2EE(options: OpenOptions): Promise<CallE2EE> {
  const lk = options.livekit as LiveKitE2EE;
  if (!lk.isE2EESupported()) throw new CallE2EEError('unsupported');
  const { room, space } = options;
  const found = (await memberKey(options.keys ?? loadKeys, space, room)) ?? linkKey(options);
  const ring = makeKeyRing(lk);
  ring.put(await lk.createKeyMaterialFromString(found.text), keyIndexFor(found.epoch), true);

  const worker = (options.worker ?? (() => new Worker(workerUrl(lk.version))))();
  const answered = workerAnswer(worker);
  answered.catch(() => undefined);

  const source = found.source;
  let epoch = found.epoch;
  let closed = false;
  let watch: ReturnType<typeof setInterval> | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let checking: Promise<void> | null = null;
  let lastHeal = 0;
  let bound: RoomE2EE | null = null;

  const later = (work: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      work();
    }, ms);
    timers.add(timer);
  };

  const retire = async (index: number) => {
    if (closed || index === keyIndexFor(epoch)) return;
    const junk = await lk.createKeyMaterialFromString(randomText());
    if (!closed && index !== keyIndexFor(epoch)) ring.put(junk, index, false);
  };

  const use = async (next: number, raw: Uint8Array) => {
    const text = keyText(raw);
    raw.fill(0);
    const material = await lk.createKeyMaterialFromString(text);
    if (closed || next <= epoch) return;
    const before = keyIndexFor(epoch);
    epoch = next;
    const index = keyIndexFor(next);
    ring.put(material, index, true);
    if (before !== index) later(() => void retire(before), RETIRE_MS);
  };

  const check = (): Promise<void> => {
    if (!source || closed) return Promise.resolve();
    checking ??= (async () => {
      try {
        source.stale();
        await source.callKey(room);
        const newest = source.epoch;
        if (newest > epoch) await use(newest, await source.callKey(room, newest));
      } catch {
        // Offline, or the keys moved on: the next look tries again.
      } finally {
        checking = null;
      }
    })();
    return checking;
  };

  const onEncryptionError: EncryptionErrorListener = (_error, participant) => {
    // No participant: someone who has left, or the worker in general; only a newer epoch can help.
    const local = participant?.isLocal === true;
    if (participant) {
      const trouble: CallTrouble = { identity: local ? '' : String(participant.identity ?? ''), kind: local ? 'local' : 'decrypt' };
      try {
        options.onTrouble?.(trouble);
      } catch {
        // The screen's trouble stays its own.
      }
    }
    if (local) return;
    const now = Date.now();
    if (now - lastHeal < HEAL_MS) return;
    lastHeal = now;
    void check();
  };

  return {
    roomOptions: { encryption: { keyProvider: ring, worker } },
    guest: source === null,
    epoch: () => epoch,
    keyIndex: () => keyIndexFor(epoch),
    async start(roomObject: unknown) {
      const target = roomObject as RoomE2EE;
      bound = target;
      target.on(lk.RoomEvent.EncryptionError, onEncryptionError);
      await target.setE2EEEnabled(true);
      await within(answered, WORKER_READY_MS);
      if (source && !closed) watch = setInterval(() => void check(), WATCH_MS);
    },
    check,
    close() {
      if (closed) return;
      closed = true;
      if (watch !== undefined) clearInterval(watch);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      bound?.off?.(lk.RoomEvent.EncryptionError, onEncryptionError);
      bound = null;
      // LiveKit leaves the worker to its owner; let the room's disconnect finish first.
      setTimeout(() => worker.terminate(), 1_500);
    },
  };
}
