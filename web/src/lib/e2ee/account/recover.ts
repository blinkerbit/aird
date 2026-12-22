// Recovering a managed account with the admin recovery kit (format §3.2,
// docs/e2ee-admin-recovery.md §4.2, §6), in the admin's own browser while
// their encryption is on. The kit gives the recovery key pair; it opens the
// person's AMK from their admin lock, and the AMK their sealed keyring, which
// must be the account the server serves and the person's checked key log
// names. A pending device found by its QR code or six words (fingerprint
// checked from the served record, as findPending) gets a cert from the
// person's newest keys and an AMK wrap; the admin's device signs the request.
// close() wipes the AMK and the keys. The kit never leaves this browser.
//
// Like approving a device of one's own, this runs on the page: the worker
// only takes Argon2id and batches of wraps (./heavy.ts).
import { getRecover, isStatus, postRecoverApprove, serverCode, type RecoverAnswer } from '../api';
import { b64u } from '../crypto/bytes';
import { kid } from '../crypto/hash';
import { unwrap } from '../crypto/kem';
import { forgetSignKey } from '../crypto/sign';
import { checkPending, matchPending, pendingOf } from '../devices/fingerprint';
import { E2EEError } from '../errors';
import { person } from '../people';
import type { Bundle, DeviceRecord, PendingDevice, Recovery } from '../types';
import { wordsToSecret } from './kit';
import { Keyring, makeBundle, openKeyring, type GenKeys } from './keyring';
import { deviceCert, deviceWrap } from './open';
import { requireSession } from './session';
import { amkContext, unlockKeyPair } from './unlocks';

function refuse(user: string, why: string): never {
  throw new E2EEError('key_change', `e2ee: ${user}'s keys don't match what the server publishes (${why})`);
}

const sameKeys = (a: Bundle, b: Bundle): boolean => a.user === b.user && a.gen === b.gen && a.enc === b.enc && a.ed === b.ed && a.pq === b.pq;

/** The keys the recovery derived, so close() can wipe them. */
class Opened {
  readonly #keyring: Keyring;
  readonly #touched = new Set<GenKeys>();

  constructor(keyring: Keyring) {
    this.#keyring = keyring;
  }

  get keyring(): Keyring {
    return this.#keyring;
  }

  gen(gen: number): GenKeys | null {
    const keys = this.#keyring.gen(gen);
    if (keys) this.#touched.add(keys);
    return keys;
  }

  newest(): GenKeys {
    return this.gen(this.#keyring.newestGen)!;
  }

  wipe(): void {
    for (const keys of this.#touched) {
      forgetSignKey(keys.sign.pq);
      keys.sign.pq.fill(0);
      keys.sign.ed.fill(0);
      keys.kem.secretKey.fill(0);
    }
    this.#touched.clear();
  }
}

/**
 * The person's keyring from their AMK, checked as a device checks its own
 * (account/open.ts, ./check): its newest generation is the one served, every
 * served bundle is its own, and the newest is the one their key log names
 * (from this device's checked view of them). E2EEError('key_change') otherwise.
 */
async function openChecked(user: string, amk: Uint8Array, answer: RecoverAnswer): Promise<Opened> {
  let opened: Opened;
  try {
    opened = new Opened(new Keyring(await openKeyring(amk, answer.keyring, user)));
  } catch {
    refuse(user, 'the keyring does not open with the admin lock');
  }
  try {
    if (opened.keyring.newestGen !== answer.gen) refuse(user, 'keyring generation');
    const served = answer.bundles ?? [];
    if (!served.some((signed) => signed.bundle?.gen === answer.gen)) refuse(user, 'no bundle for the current generation');
    for (const signed of served) {
      const keys = opened.gen(signed.bundle.gen);
      if (!keys || !sameKeys(makeBundle(user, keys), signed.bundle)) refuse(user, `generation ${signed.bundle.gen}`);
    }
    const them = await person(user, { fresh: true });
    if (them.state !== 'on' || !them.trusted || !them.newest) refuse(user, them.broken ?? 'their key log does not check on this device');
    if (!sameKeys(makeBundle(user, opened.newest()), them.newest)) refuse(user, 'the key log names other keys');
    return opened;
  } catch (error) {
    opened.wipe();
    throw error;
  }
}

function pendingList(user: string, answer: RecoverAnswer): PendingDevice[] {
  const out: PendingDevice[] = [];
  for (const item of answer.pending ?? []) {
    const record: DeviceRecord | undefined = item?.record;
    if (record?.user !== user) continue;
    try {
      out.push(pendingOf(record));
    } catch {
      // A record whose keys don't parse can't be approved: leave it out.
    }
  }
  return out;
}

/**
 * Open `user`'s managed account with the admin kit (its 24 words or whole
 * text). E2EEError 'kit_wrong' when the words are wrong or aren't the kit of
 * the server's current key, 'no_lock' when the account has no admin lock for
 * it, 'key_change' when what the lock opens isn't the account the server and
 * the key log publish, 'locked' when this admin's encryption isn't on here.
 */
export async function openRecovery(user: string, kit: string): Promise<Recovery> {
  requireSession();
  let secret: Uint8Array;
  try {
    secret = wordsToSecret(kit);
  } catch {
    throw new E2EEError('kit_wrong');
  }
  let pair;
  try {
    pair = await unlockKeyPair('admin', secret);
  } finally {
    secret.fill(0);
  }
  let amk: Uint8Array;
  let answer: RecoverAnswer;
  try {
    try {
      answer = await getRecover(user);
    } catch (error) {
      if (serverCode(error) === 'no_lock' || isStatus(error, 404)) throw new E2EEError('no_lock');
      throw error;
    }
    const lock = answer.unlock;
    if (lock?.kind !== 'admin' || lock.pub !== b64u(pair.publicKey) || lock.id !== kid(pair.publicKey)) throw new E2EEError('kit_wrong');
    try {
      amk = await unwrap(pair.secretKey, lock.wrap, amkContext(user, 'admin', lock.id));
    } catch {
      throw new E2EEError('kit_wrong');
    }
  } finally {
    pair.secretKey.fill(0);
  }
  let opened: Opened | null;
  try {
    opened = await openChecked(user, amk, answer);
  } catch (error) {
    amk.fill(0);
    throw error;
  }
  const pending = pendingList(user, answer);

  return {
    user,
    pending,
    find(input) {
      return matchPending(
        user,
        pending.map((device) => device.record),
        input,
      );
    },
    async approve(device) {
      if (!opened) throw new E2EEError('locked');
      requireSession();
      // The fingerprint is checked again from the record itself, and it must be one the server served as pending.
      const record = checkPending(user, device);
      if (!pending.some((p) => p.id === record.id && p.fingerprint === device.fingerprint)) throw new E2EEError('device_unknown');
      const cert = deviceCert(opened.newest(), record);
      const wrap = await deviceWrap(user, record, amk);
      await postRecoverApprove(user, { device: record.id, cert, wrap });
    },
    close() {
      amk.fill(0);
      opened?.wipe();
      opened = null;
    },
  };
}
