// Turning encryption on (docs/e2ee-api.md §2.2 setUp), starting over
// (resetAccount), and the methods added later: a new recovery kit, a
// passphrase, a passkey, and the locked kit for email.
import { getMe, isStatus, postKitEmail, postReset, postSetup, postUnlock, serverCode } from '../api';
import { randomBytes } from '../crypto/random';
import { e2eeHost, e2eeUser } from '../config';
import { E2EEError } from '../errors';
import type { AdminKeyRecord, SealedKeyring, SignedBundle, Unlock } from '../types';
import { adminKeyForSetup, adminUnlock } from './adminkey';
import { findWords, kitText, lockKit, unlockKit } from './kit';
import { Keyring, makeBundle, newGen, sealKeyring, signBundle } from './keyring';
import { newPasskey, passkeyUnlock, passphraseUnlock, recoveryUnlock } from './methods';
import { pinOwnAccount } from './check';
import { becomeOn, deviceCert, deviceWrap, ensureLocalDevice } from './open';
import { meSignal, requireSession } from './session';
import { refreshState } from './start';

function requireUser(): string {
  const user = e2eeUser();
  if (!user) throw new E2EEError('disabled');
  return user;
}

interface FreshAccount {
  readonly amk: Uint8Array;
  readonly keyring: Keyring;
  readonly bundle: SignedBundle;
  readonly sealed: SealedKeyring;
  readonly unlocks: Unlock[];
  readonly words: string[];
}

/** The server's admin recovery key, checked (format §3.2), when this account is managed; null otherwise or when refused. */
async function adminKeyNow(user: string): Promise<AdminKeyRecord | null> {
  const me = await freshMe();
  return adminKeyForSetup(user, me);
}

/**
 * A new generation-1 account: AMK, keyring, bundle, recovery kit, the chosen
 * methods and, `withAdmin` (setup, not reset), the admin lock of a managed account.
 */
async function freshAccount(user: string, opts: { passphrase?: string; passkey?: boolean }, withAdmin: boolean): Promise<FreshAccount> {
  // The passkey prompt first: browsers want it soon after the person's tap.
  const passkey = opts.passkey ? await newPasskey(user) : null;
  // A managed account's setup must carry the admin lock (the server answers 422
  // admin_unlock_missing without it, which is passed on as it is).
  const admin = withAdmin ? await adminKeyNow(user) : null;
  const now = Date.now();
  const amk = randomBytes(32);
  const keyring = new Keyring({ v: 1, user, gens: [newGen(1, now)] });
  const keys = keyring.newest();
  const bundle = signBundle(makeBundle(user, keys), keys, null);
  const sealed = await sealKeyring(amk, keyring.plain);
  const kit = await recoveryUnlock(user, amk, keys, now);
  const unlocks = [kit.unlock];
  if (passkey) unlocks.push(await passkeyUnlock(user, passkey, amk, keys));
  if (opts.passphrase) unlocks.push(await passphraseUnlock(user, opts.passphrase, amk, keys));
  if (admin) unlocks.push(await adminUnlock(user, admin, amk, keys, now));
  return { amk, keyring, bundle, sealed, unlocks, words: kit.words };
}

async function startOver(kind: 'setup' | 'reset', opts: { passphrase?: string; passkey?: boolean }): Promise<{ words: string[] }> {
  const user = requireUser();
  const fresh = await freshAccount(user, opts, kind === 'setup');
  const device = await ensureLocalDevice(user);
  const keys = fresh.keyring.newest();
  const body = {
    bundle: fresh.bundle,
    keyring: fresh.sealed,
    unlocks: fresh.unlocks,
    device: { record: device.record, cert: deviceCert(keys, device.record), wrap: await deviceWrap(user, device.record, fresh.amk) },
  };
  try {
    await (kind === 'setup' ? postSetup(body) : postReset(body));
  } catch (error) {
    if (kind === 'setup' && (serverCode(error) === 'exists' || isStatus(error, 409))) throw new E2EEError('exists');
    if (kind === 'reset' && serverCode(error) === 'fresh_sign_in') throw new E2EEError('fresh_sign_in');
    throw error;
  }
  await pinOwnAccount(user, fresh.bundle.bundle);
  await becomeOn(user, device, fresh.amk, fresh.keyring);
  void refreshState().catch(() => undefined);
  return { words: fresh.words };
}

/** Turn encryption on: the words are shown once. */
export function setUp(opts: { passphrase?: string; passkey?: boolean }): Promise<{ words: string[] }> {
  if (meSignal.value?.state === 'on') return Promise.reject(new E2EEError('exists'));
  return startOver('setup', opts);
}

/** Start over with a new generation 1 (everything encrypted before stays unreadable). */
export function resetAccount(): Promise<{ words: string[] }> {
  return startOver('reset', {});
}

/** A new recovery kit: replaces the 'recovery' unlock. The words are shown once. */
export async function newRecoveryKit(): Promise<{ words: string[] }> {
  const session = requireSession();
  const kit = await recoveryUnlock(session.user, session.amk, session.keyring.newest());
  await postUnlock(kit.unlock);
  void refreshState().catch(() => undefined);
  return { words: kit.words };
}

export async function setPassphrase(passphrase: string): Promise<void> {
  const session = requireSession();
  await postUnlock(await passphraseUnlock(session.user, passphrase, session.amk, session.keyring.newest()));
  void refreshState().catch(() => undefined);
}

export async function addPasskey(): Promise<void> {
  const session = requireSession();
  const made = await newPasskey(session.user);
  await postUnlock(await passkeyUnlock(session.user, made, session.amk, session.keyring.newest()));
  void refreshState().catch(() => undefined);
}

/** The kit's text for the words, the site, the username and today. */
export function kitTextFor(words: readonly string[]): string {
  return kitText(words, { host: e2eeHost(), user: requireUser(), created: Date.now() });
}

/** The kit locked with `code`, for email (docs/build-notes/e2ee-built-B.md "Locked kit"). */
export function kitBlob(words: string[], code: string): Promise<string> {
  return lockKit(kitTextFor(words), code);
}

/** Send the locked kit to the person's recovery email (signed by this device; after setup). */
export async function emailKit(blob: string): Promise<{ sentTo: string }> {
  requireSession();
  return postKitEmail(blob);
}

/** The 24 words inside a locked kit. */
export async function openKitBlob(blob: string, code: string): Promise<string[]> {
  let text: string;
  try {
    text = await unlockKit(blob, code);
  } catch (error) {
    throw new E2EEError((error as { code?: unknown }).code === 'bad_format' ? 'bad_kit' : 'bad_code');
  }
  const words = findWords(text);
  if (!words) throw new E2EEError('bad_kit');
  return words;
}

/** /api/keys/me as it is now. */
export async function freshMe() {
  const me = await getMe();
  meSignal.value = me;
  return me;
}
