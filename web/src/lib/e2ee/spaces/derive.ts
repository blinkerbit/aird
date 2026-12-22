// Keys made from an epoch key (format §5, §5.1, §10):
//   commit           = hkdf(K_e, '', L('commit|' + space + '|' + e))
//   sub(K_e, p)      = hkdf(K_e, salt = utf8(space), info = L(p + '|' + space + '|' + e))
//   chain key (prevCt) = hkdf(K_e, '', L('chain|' + space + '|' + e))
//   callKey          = hkdf(sub(K_e, 'call'), '', L('call|' + room))
import { aeadOpen, aeadSeal, importAesKey, IV_BYTES } from '../crypto/aead';
import { b64u, fromB64u, utf8 } from '../crypto/bytes';
import { hkdf, hkdfKey } from '../crypto/hkdf';
import { L } from '../crypto/label';
import { randomBytes, type Rng } from '../crypto/random';

export type SubPurpose = 'field' | 'file' | 'push' | 'call' | 'search';

export function commitOf(key: Uint8Array, space: string, epoch: number): Promise<Uint8Array> {
  return hkdf(key, null, L(`commit|${space}|${epoch}`));
}

export function subBytes(key: Uint8Array, space: string, epoch: number, purpose: SubPurpose): Promise<Uint8Array> {
  return hkdf(key, utf8(space), L(`${purpose}|${space}|${epoch}`));
}

/** sub(K_e, purpose) as a non-extractable AES-GCM key. */
export function subKey(key: Uint8Array, space: string, epoch: number, purpose: SubPurpose, usages: readonly KeyUsage[] = ['encrypt', 'decrypt']): Promise<CryptoKey> {
  return hkdfKey(key, utf8(space), L(`${purpose}|${space}|${epoch}`), usages);
}

/** The push key for sealing (sealPush): made from K_e when needed, never kept. */
export function pushSealKey(key: Uint8Array, space: string, epoch: number): Promise<CryptoKey> {
  return subKey(key, space, epoch, 'push', ['encrypt']);
}

export async function callKeyOf(key: Uint8Array, space: string, epoch: number, room: string): Promise<Uint8Array> {
  return hkdf(await subBytes(key, space, epoch, 'call'), null, L(`call|${room}`));
}

const chainLabel = (space: string, epoch: number) => L(`chain|${space}|${epoch}`);

/** prevCt: K_{e-1} sealed inside K_e. */
export async function sealPrev(key: Uint8Array, space: string, epoch: number, previous: Uint8Array, rng: Rng = randomBytes): Promise<{ iv: string; ct: string }> {
  const label = chainLabel(space, epoch);
  const iv = rng(IV_BYTES);
  const ct = await aeadSeal(await hkdf(key, null, label), iv, previous, label);
  return { iv: b64u(iv), ct: b64u(ct) };
}

export async function openPrev(key: Uint8Array, space: string, epoch: number, prevCt: { readonly iv: string; readonly ct: string }): Promise<Uint8Array> {
  const label = chainLabel(space, epoch);
  return aeadOpen(await hkdf(key, null, label), fromB64u(prevCt.iv, IV_BYTES), fromB64u(prevCt.ct), label);
}

/** The keys one epoch gives, as CryptoKeys (epoch 0 is a legacy key: only `legacy`). */
export interface EpochKeys {
  readonly epoch: number;
  readonly field?: CryptoKey;
  readonly file?: CryptoKey;
  /** Decrypt-only: kept in spaceKeys for the service worker and openPush (sealing uses pushSealKey). */
  readonly push?: CryptoKey;
  readonly legacy?: CryptoKey;
}

export async function epochKeys(key: Uint8Array, space: string, epoch: number): Promise<EpochKeys> {
  if (epoch === 0) return { epoch, legacy: await importAesKey(key) };
  const [field, file, push] = await Promise.all([subKey(key, space, epoch, 'field'), subKey(key, space, epoch, 'file'), subKey(key, space, epoch, 'push', ['decrypt'])]);
  return { epoch, field, file, push };
}
