// One space's keys (format §5): its epochs, the newest wrap for me, the chain
// back through prevCt, and making a new epoch when the space becomes ready or
// needs rotating. Keys opened once are kept in IndexedDB (store.ts
// spaceKeys) as non-extractable CryptoKeys, with K_e sealed under the device
// key for the few jobs that need the raw bytes (prevCt, grants, calls). Every
// epoch kept has a decrypt-only push key, which the service worker reads.
import { signal, type Signal } from '@preact/signals';
import { getSpace, postEpoch, postWraps, serverCode, isStatus, type EpochEnvelope, type EpochRecord, type SpaceAnswer } from '../api';
import { requireSession, type OpenSession } from '../account/session';
import { b64u, equalBytes, fromAnyB64, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { OpenError, aeadOpen, IV_BYTES } from '../crypto/aead';
import { unwrap } from '../crypto/kem';
import { randomBytes } from '../crypto/random';
import { hsign, hverify } from '../crypto/sign';
import { openForDevice, sealForDevice } from '../devices/local';
import { E2EEError, isE2EEError } from '../errors';
import { forgetPeople, people } from '../people';
import { signPub } from '../people/verify';
import { getSpaceKey, heldEpochs, putSpaceKey } from '../store';
import { heavy } from '../worker-client';
import type { SealedPush, SpaceError, SpaceHandle, SpaceStatus, Wrap } from '../types';
import { callKeyOf, commitOf, epochKeys, openPrev, pushSealKey, sealPrev, type EpochKeys } from './derive';
import { legacySourceFor } from './legacy';
import { checkedPushEpoch, openPushChecked, type PushText } from './push';
import { openField, sealField, sealedEpoch, sealPushText } from './sealed';

/** How long a space's server answer is used before asking again (seal, fileKey). */
export const ANSWER_TTL_MS = 30_000;

export const spaceWrapContext = (space: string, epoch: number, member: string, gen: number) => `space|${space}|${epoch}|${member}|${gen}`;
const keyLabel = (space: string, epoch: number) => `space-key|${space}|${epoch}`;

export interface SpaceOptions {
  /** A chat's old 32-byte conversation key: becomes epoch 0 when epoch 1 is made (format §6.4). Default: the kind's setLegacyKeySource. */
  readonly legacyKey?: () => Promise<Uint8Array | null>;
  /** Start without prevCt (new members can't see older content). */
  readonly cutHistory?: boolean;
}

const EMPTY: SpaceStatus = { e2e: false, ready: false, waiting: [], epoch: 0 };

/** A kept entry has what the service worker needs: a decrypt-only push key (epoch 0 has none). */
function pushKept(entry: { readonly epoch: number; readonly push?: CryptoKey }): boolean {
  if (entry.epoch === 0) return true;
  const usages = entry.push?.usages ?? [];
  return usages.length === 1 && usages[0] === 'decrypt';
}

export class Space implements SpaceHandle {
  readonly id: string;
  readonly status: Signal<SpaceStatus> = signal(EMPTY);
  options: SpaceOptions;
  #answer: SpaceAnswer | null = null;
  #at = 0;
  readonly #records = new Map<number, EpochEnvelope>();
  readonly #raw = new Map<number, Uint8Array>();
  readonly #keys = new Map<number, EpochKeys>();
  #loading: Promise<SpaceAnswer> | null = null;
  #making: Promise<void> | null = null;

  constructor(id: string, options: SpaceOptions = {}) {
    this.id = id;
    this.options = options;
  }

  // ---- the server's answer ---------------------------------------------------

  #show(error?: SpaceError): void {
    const a = this.#answer;
    const next: SpaceStatus = a ? { e2e: a.state === 'e2e', ready: a.ready, waiting: [...(a.waiting ?? [])], epoch: a.epoch } : EMPTY;
    this.status.value = error ? { ...next, error } : next;
  }

  #fail(code: SpaceError, message?: string): never {
    this.#show(code);
    // Ask the server again next time: what it served didn't hold up.
    this.#at = 0;
    throw new E2EEError(code, message);
  }

  async refresh(): Promise<void> {
    await this.#load(0);
  }

  async #load(maxAge: number): Promise<SpaceAnswer> {
    if (this.#answer && Date.now() - this.#at <= maxAge) return this.#answer;
    this.#loading ??= (async () => {
      try {
        const answer = await getSpace(this.id);
        this.#answer = answer;
        this.#at = Date.now();
        for (const envelope of answer.epochs ?? []) this.#records.set(envelope.record.epoch, envelope);
        this.#show();
        return answer;
      } catch (error) {
        if (serverCode(error) === 'not_member' || isStatus(error, 403)) this.#fail('not_member');
        throw error;
      } finally {
        this.#loading = null;
      }
    })();
    return this.#loading;
  }

  /** Forget the cached answer (a live event, a write that was refused). */
  stale(): void {
    this.#at = 0;
  }

  async #record(epoch: number): Promise<EpochEnvelope | null> {
    const hit = this.#records.get(epoch);
    if (hit) return hit;
    const older = await getSpace(this.id, epoch + 1);
    for (const envelope of older.epochs ?? []) this.#records.set(envelope.record.epoch, envelope);
    return this.#records.get(epoch) ?? null;
  }

  // ---- keys ------------------------------------------------------------------

  async #keep(session: OpenSession, epoch: number, raw: Uint8Array): Promise<EpochKeys> {
    this.#raw.set(epoch, raw);
    const keys = await epochKeys(raw, this.id, epoch);
    this.#keys.set(epoch, keys);
    await putSpaceKey({
      space: this.id,
      epoch,
      ...(keys.field ? { field: keys.field } : {}),
      ...(keys.file ? { file: keys.file } : {}),
      ...(keys.push ? { push: keys.push } : {}),
      ...(keys.legacy ? { legacy: keys.legacy } : {}),
      keyCt: await sealForDevice(session.device, raw, keyLabel(this.id, epoch)),
      at: Date.now(),
    });
    return keys;
  }

  /** Checks an epoch key against its record: the commit always; the signature and signer for the newest one. */
  async #check(session: OpenSession, raw: Uint8Array, envelope: EpochEnvelope | null, full: boolean, epoch: number): Promise<void> {
    if (!envelope) {
      if (full || epoch > 0) this.#fail('no_key', 'e2ee: no epoch record');
      return;
    }
    const record = envelope.record;
    if (record.v !== 1 || record.space !== this.id || record.epoch !== epoch) this.#fail('no_key', 'e2ee: epoch record does not fit');
    if (!equalBytes(await commitOf(raw, this.id, epoch), fromB64u(record.commit))) this.#fail('no_key', 'e2ee: epoch key does not match its commit');
    if (!full) return;
    if (!(await this.#signedBy(session, record, envelope.sig))) this.#fail('key_change', `e2ee: epoch ${epoch} signature does not check`);
    const answer = this.#answer;
    const member = answer?.members.some((m) => m.user === record.by);
    // A signer who already left: only while the space waits to rotate (sealing rotates first).
    if (!member && !answer?.rotateNeeded) this.#fail('key_change', 'e2ee: epoch made by someone who is not a member');
  }

  async #signedBy(session: OpenSession, record: EpochRecord, sig: EpochEnvelope['sig']): Promise<boolean> {
    if (record.by === session.user) {
      const keys = session.keyring.gen(record.gen);
      return keys !== null && hverify(keys.pub, 'epoch', record, sig);
    }
    const signer = (await people([record.by])).get(record.by);
    if (!signer || signer.broken) return false;
    const bundle = signer.bundles.find((b) => b.gen === record.gen);
    return bundle !== undefined && hverify(signPub(bundle), 'epoch', record, sig);
  }

  /** K_e from what this device keeps, a newer key it keeps, or my wrap on the server. */
  async #rawKey(epoch: number): Promise<Uint8Array> {
    const hit = this.#raw.get(epoch);
    if (hit) return hit;
    const session = requireSession();
    const kept = await getSpaceKey(this.id, epoch);
    if (kept) {
      let raw: Uint8Array | null = null;
      try {
        raw = await openForDevice(session.device, kept.keyCt, keyLabel(this.id, epoch));
      } catch {
        // Sealed under a device key this browser no longer has: fetch again.
      }
      if (raw) {
        // Kept by an older build without the push key: keep it again, with one.
        if (!pushKept(kept)) await this.#keep(session, epoch, raw);
        this.#raw.set(epoch, raw);
        return raw;
      }
    }
    const newer = (await heldEpochs(this.id)).find((held) => held > epoch && held !== epoch);
    let top: number;
    let raw: Uint8Array;
    if (newer !== undefined && (await getSpaceKey(this.id, newer))) {
      top = newer;
      raw = await this.#rawKey(newer);
    } else {
      ({ top, raw } = await this.#fromWrap(session, epoch));
    }
    for (let at = top; at > epoch; at--) raw = await this.#down(session, at, raw);
    return raw;
  }

  /** My wrap's key (the newest I hold), checked in full. */
  async #fromWrap(session: OpenSession, need: number): Promise<{ top: number; raw: Uint8Array }> {
    let answer = await this.#load(ANSWER_TTL_MS);
    if (!answer.myWrap || answer.myWrap.epoch < need) answer = await this.#load(0);
    const mine = answer.myWrap;
    if (!mine || mine.epoch < need) this.#fail('no_key');
    const keys = session.keyring.gen(mine.gen);
    if (!keys) this.#fail('no_key', 'e2ee: wrapped for a generation this keyring lacks');
    let raw: Uint8Array;
    try {
      raw = await unwrap(keys.kem.secretKey, mine.wrap, spaceWrapContext(this.id, mine.epoch, session.user, mine.gen));
    } catch (error) {
      if (error instanceof OpenError) this.#fail('no_key', 'e2ee: my wrap does not open');
      throw error;
    }
    await this.#check(session, raw, await this.#record(mine.epoch), true, mine.epoch);
    await this.#keep(session, mine.epoch, raw);
    return { top: mine.epoch, raw };
  }

  /** K_{e-1} from K_e's record (prevCt), checked against its commit. */
  async #down(session: OpenSession, epoch: number, raw: Uint8Array): Promise<Uint8Array> {
    const envelope = await this.#record(epoch);
    const prevCt = envelope?.record.prevCt;
    if (!prevCt) this.#fail('no_key', 'e2ee: history before this epoch is cut');
    let previous: Uint8Array;
    try {
      previous = await openPrev(raw, this.id, epoch, prevCt);
    } catch {
      this.#fail('no_key', 'e2ee: prevCt does not open');
    }
    await this.#check(session, previous, await this.#record(epoch - 1).catch(() => null), false, epoch - 1);
    await this.#keep(session, epoch - 1, previous);
    return previous;
  }

  async #keysFor(epoch: number): Promise<EpochKeys> {
    const hit = this.#keys.get(epoch);
    if (hit) return hit;
    const kept = await getSpaceKey(this.id, epoch);
    if (kept && (kept.field || kept.legacy) && pushKept(kept)) {
      const keys: EpochKeys = { epoch, ...(kept.field ? { field: kept.field } : {}), ...(kept.file ? { file: kept.file } : {}), ...(kept.push ? { push: kept.push } : {}), ...(kept.legacy ? { legacy: kept.legacy } : {}) };
      this.#keys.set(epoch, keys);
      return keys;
    }
    const raw = await this.#rawKey(epoch);
    return this.#keys.get(epoch) ?? this.#keep(requireSession(), epoch, raw);
  }

  // ---- making epochs ---------------------------------------------------------

  async #wrapsFor(session: OpenSession, raw: Uint8Array, epoch: number, members: readonly string[]): Promise<{ wraps: Record<string, Wrap>; untrusted: string[] }> {
    const others = members.filter((m) => m !== session.user);
    const found = await people(others);
    const targets: { member: string; publicKey: Uint8Array; ctx: string }[] = [];
    const untrusted: string[] = [];
    if (members.includes(session.user)) {
      const mine = session.keyring.newest();
      targets.push({ member: session.user, publicKey: mine.kem.publicKey, ctx: spaceWrapContext(this.id, epoch, session.user, mine.gen) });
    }
    for (const member of others) {
      const person = found.get(member);
      if (!person?.trusted || !person.newest) {
        untrusted.push(member);
        continue;
      }
      targets.push({ member, publicKey: fromB64u(person.newest.enc), ctx: spaceWrapContext(this.id, epoch, member, person.newest.gen) });
    }
    const made = await (await heavy()).wrapMany(raw, targets.map(({ publicKey, ctx }) => ({ publicKey, ctx })));
    const wraps: Record<string, Wrap> = {};
    targets.forEach((target, i) => {
      wraps[target.member] = made[i]!;
    });
    return { wraps, untrusted };
  }

  /** The new epoch's key, record, signature and wraps (and epoch 0 for a legacy chat). */
  async #build(session: OpenSession, answer: SpaceAnswer, next: number) {
    const members = answer.members.filter((m) => m.on).map((m) => m.user);
    if (!members.includes(session.user)) this.#fail('not_member');
    let previous: Uint8Array | null = null;
    if (next > 1 && !this.options.cutHistory) previous = await this.#rawKey(next - 1);
    // Looked up now, so a source registered after this handle was made counts.
    const legacySource = this.options.legacyKey ?? legacySourceFor(this.id);
    const legacy = next === 1 && legacySource ? await legacySource() : null;
    if (legacy) previous = legacy;
    const raw = randomBytes(32);
    const keys = session.keyring.newest();
    const record: EpochRecord = {
      v: 1,
      space: this.id,
      epoch: next,
      by: session.user,
      dev: session.device.id,
      gen: keys.gen,
      commit: b64u(await commitOf(raw, this.id, next)),
      prevCt: previous ? await sealPrev(raw, this.id, next, previous) : null,
      at: Date.now(),
    };
    const { wraps, untrusted } = await this.#wrapsFor(session, raw, next, members);
    if (untrusted.length) this.#fail('key_change', `e2ee: keys to check first: ${untrusted.join(', ')}`);
    const body: Parameters<typeof postEpoch>[1] = { record, sig: hsign(keys.sign, 'epoch', record), wraps };
    if (legacy) {
      const record0: EpochRecord = { ...record, epoch: 0, commit: b64u(await commitOf(legacy, this.id, 0)), prevCt: null };
      body.legacy = { epoch0: { record: record0, sig: hsign(keys.sign, 'epoch', record0) } };
    }
    return { raw, legacy, body, gen: keys.gen };
  }

  async #make(next: number, attempt = 0): Promise<void> {
    const session = requireSession();
    const answer = await this.#load(0);
    if (answer.epoch >= next) return; // someone else made it
    const { raw, legacy, body, gen } = await this.#build(session, answer, next);
    try {
      await postEpoch(this.id, body);
    } catch (error) {
      // 409 stale_epoch (someone else was first), 422 missing_wraps or
      // wrong_key (membership or someone's keys moved on): ask again, once.
      // By status: the engine keeps the server's `detail` instead of its code.
      const retry = isStatus(error, 409) || isStatus(error, 422);
      if (retry && attempt < 1) {
        this.stale();
        forgetPeople();
        return this.#make(next, attempt + 1);
      }
      if (serverCode(error) === 'stale_epoch') return;
      throw error;
    }
    if (legacy) await this.#keep(session, 0, legacy);
    await this.#keep(session, next, raw);
    this.#records.set(next, { record: body.record, sig: body.sig });
    this.#answer = { ...answer, state: 'e2e', epoch: next, rotateNeeded: false, myWrap: { epoch: next, gen, wrap: body.wraps[session.user]! } };
    this.#show();
  }

  #makeOnce(next: number): Promise<void> {
    this.#making ??= this.#make(next).finally(() => {
      this.#making = null;
    });
    return this.#making;
  }

  async ensure(): Promise<boolean> {
    const answer = await this.#load(0);
    if (answer.state === 'e2e') return true;
    if (!answer.ready) return false;
    await this.#makeOnce(1);
    return this.#answer?.state === 'e2e';
  }

  /** A new epoch for the current members (after someone left or rotated). */
  async rotate(): Promise<void> {
    const answer = await this.#load(0);
    if (answer.state !== 'e2e') return;
    await this.#makeOnce(answer.epoch + 1);
  }

  /** The epoch new writes use: e2e checked, rotated first when the space needs it. */
  async #writeEpoch(): Promise<number> {
    let answer = await this.#load(ANSWER_TTL_MS);
    if (answer.state !== 'e2e' && !(await this.ensure())) this.#fail('no_key', 'e2ee: this space is not end-to-end yet');
    answer = this.#answer!;
    if (answer.rotateNeeded) {
      await this.rotate();
      answer = this.#answer!;
      if (answer.rotateNeeded) this.#fail('no_key', 'e2ee: the space still needs a new key');
    }
    return answer.epoch;
  }

  /** Wrap the epoch's key for members waiting for it (grants). Returns those skipped (keys to check). */
  async grant(epoch: number, members: readonly string[]): Promise<string[]> {
    const session = requireSession();
    const raw = await this.#rawKey(epoch);
    const { wraps, untrusted } = await this.#wrapsFor(session, raw, epoch, members);
    if (Object.keys(wraps).length) await postWraps(this.id, epoch, wraps);
    return untrusted;
  }

  // ---- sealing -----------------------------------------------------------------

  async seal(field: string, text: string): Promise<string> {
    const epoch = await this.#writeEpoch();
    const keys = await this.#keysFor(epoch);
    return sealField(keys.field!, this.id, epoch, field, text);
  }

  async open(field: string, sealed: string): Promise<string> {
    const epoch = sealedEpoch(sealed);
    if (epoch === 0) throw new E2EEError('no_key', 'e2ee: epoch 0 is a legacy key; use legacyKey()');
    let keys: EpochKeys;
    try {
      keys = await this.#keysFor(epoch);
    } catch (error) {
      if (!isE2EEError(error, 'no_key')) throw error;
      this.stale();
      keys = await this.#keysFor(epoch);
    }
    const text = await openField(keys.field!, this.id, field, sealed);
    if (this.status.value.error) this.#show();
    return text;
  }

  async sealJSON(field: string, value: unknown): Promise<string> {
    return this.seal(field, canon(value));
  }

  async openJSON<T>(field: string, sealed: string): Promise<T> {
    return JSON.parse(await this.open(field, sealed)) as T;
  }

  async sealPush(n: { title: string; body: string; url?: string }): Promise<SealedPush> {
    const epoch = await this.#writeEpoch();
    await this.#keysFor(epoch); // keeps the epoch (and its push key) on this device
    return sealPushText(await pushSealKey(await this.#rawKey(epoch), this.id, epoch), this.id, epoch, n);
  }

  /** A notification's text sealed with sealPush (format §8), checked as the service worker checks it. */
  async openPush(sealed: SealedPush): Promise<PushText> {
    const epoch = checkedPushEpoch(sealed, this.id);
    let keys: EpochKeys;
    try {
      keys = await this.#keysFor(epoch);
    } catch (error) {
      if (!isE2EEError(error, 'no_key')) throw error;
      this.stale();
      keys = await this.#keysFor(epoch);
    }
    if (!keys.push) throw new E2EEError('no_key');
    return openPushChecked(keys.push, sealed);
  }

  /** The container key for attachments: the given epoch's (reading), or the newest (writing). */
  async fileKey(epoch?: number): Promise<CryptoKey> {
    const e = epoch ?? (await this.#writeEpoch());
    const keys = await this.#keysFor(e);
    if (!keys.file) throw new E2EEError('no_key');
    return keys.file;
  }

  /** The newest epoch number (after fileKey(), sealPush() or seal() it is the one they used). */
  get epoch(): number {
    return this.#answer?.epoch ?? 0;
  }

  async callKey(room: string, epoch?: number): Promise<Uint8Array> {
    const e = epoch ?? (await this.#writeEpoch());
    return callKeyOf(await this.#rawKey(e), this.id, e, room);
  }

  /** Epoch 0's key (an imported legacy chat key), for old messages ({v:1, iv, ct}, aad = the conversation id). */
  async legacyKey(): Promise<CryptoKey | null> {
    try {
      return (await this.#keysFor(0)).legacy ?? null;
    } catch (error) {
      if (isE2EEError(error, 'no_key')) return null;
      throw error;
    }
  }

  /** Open an old chat message sealed with K_0 (format §6.4): AES-GCM, aad = the conversation id. */
  async openLegacy(meta: { readonly iv: string; readonly ct: string }, aad: string = this.id.replace(/^chat:/, '')): Promise<string> {
    const key = await this.legacyKey();
    if (!key) throw new E2EEError('no_key');
    const iv = fromAnyB64(meta.iv);
    if (iv.length !== IV_BYTES) throw new E2EEError('no_key', 'e2ee: bad legacy iv');
    return fromUtf8(await aeadOpen(key, iv, fromAnyB64(meta.ct), utf8(aad)));
  }

  /** Sign-out: forget raw keys held in memory. */
  forget(): void {
    for (const raw of this.#raw.values()) raw.fill(0);
    this.#raw.clear();
    this.#keys.clear();
    this.#records.clear();
    this.#answer = null;
    this.status.value = EMPTY;
  }
}
