// Passkey unlock through the WebAuthn PRF extension (format §3): the
// authenticator's PRF output for a 32-byte salt is the secret. There is no
// server challenge to check: the challenge is local and random, and only the
// PRF output matters. The credential is separate from Aird's sign-in passkeys
// (its own user handle), so making it never replaces one of those.
import { ab, b64u, concat, fromB64u, utf8 } from '../crypto/bytes';
import { sha256 } from '../crypto/hash';
import { L } from '../crypto/label';
import { randomBytes } from '../crypto/random';
import { E2EEError } from '../errors';
import type { Unlock } from '../types';

export const PRF_SALT_BYTES = 32;

interface PrfResults {
  readonly enabled?: boolean;
  readonly results?: { readonly first?: BufferSource };
}

function credentials(): CredentialsContainer | null {
  return typeof navigator !== 'undefined' && navigator.credentials ? navigator.credentials : null;
}

/** Whether this browser says it can do passkeys with PRF. */
export async function passkeyPrfSupported(): Promise<boolean> {
  const pkc = (globalThis as { PublicKeyCredential?: { getClientCapabilities?: () => Promise<Record<string, boolean>> } }).PublicKeyCredential;
  if (!pkc || !credentials()) return false;
  try {
    const caps = await pkc.getClientCapabilities?.();
    return caps?.['extension:prf'] === true;
  } catch {
    return false;
  }
}

function prfOutput(credential: PublicKeyCredential): Uint8Array<ArrayBuffer> | null {
  const prf = (credential.getClientExtensionResults() as { prf?: PrfResults }).prf;
  const first = prf?.results?.first;
  if (!first) return null;
  return ab(first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer, first.byteOffset, first.byteLength));
}

function cancelled(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

export interface PasskeySecret {
  readonly credentialId: string;
  readonly secret: Uint8Array;
}

/** Ask for one of `unlocks`' passkeys and return its PRF output. */
export async function evaluatePasskey(unlocks: readonly Unlock[], rpId: string): Promise<PasskeySecret> {
  const container = credentials();
  if (!container) throw new E2EEError('passkey_unsupported');
  const evalByCredential: Record<string, { first: Uint8Array<ArrayBuffer> }> = {};
  for (const unlock of unlocks) evalByCredential[unlock.id] = { first: fromB64u(unlock.params['salt'], PRF_SALT_BYTES) };
  let credential: Credential | null;
  try {
    credential = await container.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId,
        allowCredentials: unlocks.map((unlock) => ({ type: 'public-key', id: fromB64u(unlock.id) })),
        userVerification: 'required',
        extensions: { prf: { evalByCredential } },
      },
    });
  } catch (error) {
    throw new E2EEError(cancelled(error) ? 'passkey_cancelled' : 'passkey_unsupported');
  }
  if (!credential) throw new E2EEError('passkey_cancelled');
  const pkc = credential as PublicKeyCredential;
  const secret = prfOutput(pkc);
  if (!secret) throw new E2EEError('passkey_unsupported', 'e2ee: this passkey gave no PRF output');
  return { credentialId: b64u(new Uint8Array(pkc.rawId)), secret };
}

/** Make a new PRF passkey for `user` and return its id, salt and PRF output. */
export async function createPasskey(user: string, rpId: string): Promise<PasskeySecret & { salt: Uint8Array }> {
  const container = credentials();
  if (!container) throw new E2EEError('passkey_unsupported');
  const salt = randomBytes(PRF_SALT_BYTES);
  let credential: Credential | null;
  try {
    credential = await container.create({
      publicKey: {
        rp: { id: rpId, name: 'Aird' },
        user: { id: sha256(concat(L('passkey-user|'), utf8(user))).slice(0, 16), name: user, displayName: `${user} (Aird encryption)` },
        challenge: randomBytes(32),
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        extensions: { prf: { eval: { first: salt } } },
      },
    });
  } catch (error) {
    throw new E2EEError(cancelled(error) ? 'passkey_cancelled' : 'passkey_unsupported');
  }
  if (!credential) throw new E2EEError('passkey_cancelled');
  const pkc = credential as PublicKeyCredential;
  const credentialId = b64u(new Uint8Array(pkc.rawId));
  const prf = (pkc.getClientExtensionResults() as { prf?: PrfResults }).prf;
  let secret = prfOutput(pkc);
  if (!secret) {
    // Some browsers only say PRF is enabled at creation; evaluating needs a get().
    if (prf?.enabled === false) throw new E2EEError('passkey_unsupported', 'e2ee: this passkey has no PRF');
    const stub: Unlock = { v: 1, kind: 'passkey', id: credentialId, params: { salt: b64u(salt) }, pub: '', wrap: { v: 1, kid: '', kem: '', iv: '', w: '' } };
    secret = ab((await evaluatePasskey([stub], rpId)).secret);
  }
  return { credentialId, secret, salt };
}
