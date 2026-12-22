// OpenPGP for mail, with openpgp.js v6 loaded only when a key is made, a
// message is opened or one is encrypted (about 130 KB, never in a first load).
//
// Keys are Curve25519: an RFC 9580 v6 key (Ed25519 primary, X25519 subkey),
// or the older v4 form (EdDSA + cv25519) where a server refuses v6. Stalwart
// 1.2 would take ML-KEM-768+X25519 too, but openpgp.js 6.3 can't make those
// keys yet (its post-quantum code isn't in the published build).
import type * as OpenPGP from 'openpgp';
import type { MailKeyAlgo } from './format';

type Pgp = typeof OpenPGP;
let loading: Promise<Pgp> | null = null;

export function loadPgp(): Promise<Pgp> {
  loading ??= import('openpgp').then(
    (module) => module,
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

export interface NewKey {
  readonly fp: string;
  readonly algo: MailKeyAlgo;
  readonly publicKey: string;
  readonly privateKey: string;
}

/** A new key for `address` (v6 unless `legacy`), never expiring, without a passphrase (it is sealed instead). */
export async function makeKey(address: string, name: string, legacy = false): Promise<NewKey> {
  const pgp = await loadPgp();
  const userIDs = [{ name: name || address, email: address }];
  const made = legacy
    ? await pgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs, format: 'object' })
    : await pgp.generateKey({ type: 'curve25519', userIDs, format: 'object', config: { v6Keys: true } });
  return {
    fp: made.publicKey.getFingerprint().toLowerCase(),
    algo: legacy ? 'curve25519-v4' : 'curve25519-v6',
    publicKey: made.publicKey.armor(),
    privateKey: made.privateKey.armor(),
  };
}

/** The fingerprint of an armored public key (lower-case hex), or null when it isn't one. */
export async function fingerprintOf(armored: string): Promise<string | null> {
  const pgp = await loadPgp();
  try {
    const key = await pgp.readKey({ armoredKey: armored });
    return key.isPrivate() ? null : key.getFingerprint().toLowerCase();
  } catch {
    return null;
  }
}

/** Encrypt bytes to every key in `publicKeys` (armored); the armored message. */
export async function encryptTo(bytes: Uint8Array, publicKeys: readonly string[]): Promise<string> {
  const pgp = await loadPgp();
  const encryptionKeys = await Promise.all(publicKeys.map((armoredKey) => pgp.readKey({ armoredKey })));
  const message = await pgp.createMessage({ binary: bytes });
  const armored: unknown = await pgp.encrypt({ message, encryptionKeys, format: 'armored' });
  if (typeof armored !== 'string') throw new Error('not encrypted');
  return armored;
}

export type OpenedKeys = readonly OpenPGP.PrivateKey[];

export async function readPrivateKeys(armored: readonly string[]): Promise<OpenedKeys> {
  const pgp = await loadPgp();
  const out: OpenPGP.PrivateKey[] = [];
  for (const armoredKey of armored) {
    try {
      out.push(await pgp.readPrivateKey({ armoredKey }));
    } catch {
      // A key that doesn't read is skipped; the others may still open the message.
    }
  }
  return out;
}

const ARMOR = '-----BEGIN PGP MESSAGE-----';

/** Decrypt an OpenPGP message (armored text or binary packets) with any of `keys`. */
export async function decrypt(data: Uint8Array, keys: OpenedKeys): Promise<Uint8Array> {
  const pgp = await loadPgp();
  const head = new TextDecoder().decode(data.subarray(0, 4096));
  const message = head.includes(ARMOR)
    ? await pgp.readMessage({ armoredMessage: new TextDecoder().decode(data) })
    : await pgp.readMessage({ binaryMessage: data });
  const result: unknown = await pgp.decrypt({ message, decryptionKeys: [...keys], format: 'binary' });
  const plain = (result as { readonly data?: unknown }).data;
  if (!ArrayBuffer.isView(plain)) throw new Error('not decrypted');
  return new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength);
}
