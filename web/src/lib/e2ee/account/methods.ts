// Making unlock methods: the recovery kit, a passphrase (Argon2id in the
// worker) and a passkey (WebAuthn PRF). Each comes out signed by the account's
// newest generation and wrapping the current AMK.
import { ARGON2_PARAMS, ARGON2_SALT_BYTES, passphraseBytes } from '../crypto/argon2';
import { b64u } from '../crypto/bytes';
import { randomBytes } from '../crypto/random';
import { e2eeHost } from '../config';
import { guessDeviceName } from '../devices/name';
import { heavy } from '../worker-client';
import type { Unlock } from '../types';
import { secretToWords } from './kit';
import type { GenKeys } from './keyring';
import { createPasskey, type PasskeySecret } from './passkey';
import { makeUnlock } from './unlocks';

export async function recoveryUnlock(user: string, amk: Uint8Array, signer: GenKeys, now = Date.now()): Promise<{ unlock: Unlock; words: string[] }> {
  const secret = randomBytes(32);
  const words = secretToWords(secret);
  const unlock = await makeUnlock(user, { kind: 'recovery', id: 'kit', params: { created: now } }, secret, amk, signer);
  secret.fill(0);
  return { unlock, words };
}

export async function passphraseSecret(passphrase: string, salt: Uint8Array, params = ARGON2_PARAMS): Promise<Uint8Array> {
  return (await heavy()).argon2id(passphraseBytes(passphrase), salt, params);
}

export async function passphraseUnlock(user: string, passphrase: string, amk: Uint8Array, signer: GenKeys): Promise<Unlock> {
  const salt = randomBytes(ARGON2_SALT_BYTES);
  const secret = await passphraseSecret(passphrase, salt);
  const params = { salt: b64u(salt), m: ARGON2_PARAMS.m, t: ARGON2_PARAMS.t, p: ARGON2_PARAMS.p };
  return makeUnlock(user, { kind: 'passphrase', id: 'pass', params }, secret, amk, signer);
}

/** Step one of a passkey method: the WebAuthn prompt (call it first, while the tap still counts). */
export function newPasskey(user: string): Promise<PasskeySecret & { salt: Uint8Array }> {
  return createPasskey(user, e2eeHost());
}

/** Step two: the unlock record for a passkey made with newPasskey(). */
export function passkeyUnlock(user: string, made: PasskeySecret & { salt: Uint8Array }, amk: Uint8Array, signer: GenKeys): Promise<Unlock> {
  const params = { salt: b64u(made.salt), name: `${guessDeviceName()} passkey`.slice(0, 80) };
  return makeUnlock(user, { kind: 'passkey', id: made.credentialId, params }, made.secret, amk, signer);
}
