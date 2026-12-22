// This browser's device (format §3, §9): an X-Wing pair and an Ed25519 key
// made here that never leave it. Their seeds (and, once unlocked, the AMK) are
// sealed under a non-extractable AES-GCM key kept beside them in IndexedDB, so
// reading the database file alone doesn't give the keys away.
import { aeadOpen, aeadSeal, IV_BYTES } from '../crypto/aead';
import { b64u, FormatError, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { kemKeyPair, type KemKeyPair } from '../crypto/kem';
import { L } from '../crypto/label';
import { randomBytes, type Rng } from '../crypto/random';
import { edPublic } from '../crypto/sign';
import { getDevice, putDevice, type DeviceEntry } from '../store';
import type { DeviceRecord } from '../types';

export interface LocalDevice {
  readonly user: string;
  readonly id: string;
  readonly record: DeviceRecord;
  readonly kem: KemKeyPair;
  readonly edSeed: Uint8Array;
  readonly edPub: Uint8Array;
  readonly wrapKey: CryptoKey;
  /** The account master key once this device has opened the account. */
  amk: Uint8Array | null;
}

interface Secrets {
  readonly enc: string;
  readonly ed: string;
  readonly amk?: string;
}

const aad = (user: string, id: string) => L(`device|${user}|${id}`);

async function seal(device: Pick<LocalDevice, 'user' | 'id' | 'wrapKey'>, secrets: Secrets, rng: Rng) {
  const iv = rng(IV_BYTES);
  const ct = await aeadSeal(device.wrapKey, iv, utf8(canon(secrets)), aad(device.user, device.id));
  return { iv: b64u(iv), ct: b64u(ct) };
}

async function save(device: LocalDevice, createdAt: number, rng: Rng): Promise<void> {
  const secrets: Secrets = { enc: b64u(device.kem.secretKey), ed: b64u(device.edSeed), ...(device.amk ? { amk: b64u(device.amk) } : {}) };
  const entry: DeviceEntry = {
    user: device.user,
    id: device.id,
    wrapKey: device.wrapKey,
    sealed: await seal(device, secrets, rng),
    record: device.record as unknown as Record<string, unknown>,
    createdAt,
  };
  await putDevice(entry);
}

/** A new device for `user`, kept in IndexedDB. */
export async function createLocalDevice(user: string, info: { name: string; now?: number; rng?: Rng }): Promise<LocalDevice> {
  const rng = info.rng ?? randomBytes;
  const now = info.now ?? Date.now();
  const kem = kemKeyPair(rng(32));
  const edSeed = rng(32);
  const edPub = edPublic(edSeed);
  const id = b64u(rng(16));
  const record: DeviceRecord = { v: 1, user, id, enc: b64u(kem.publicKey), ed: b64u(edPub), name: info.name.slice(0, 80), platform: 'web', created: now };
  const wrapKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const device: LocalDevice = { user, id, record, kem, edSeed, edPub, wrapKey, amk: null };
  await save(device, now, rng);
  return device;
}

/** This browser's device for `user`, or null (none yet, or it belongs to someone else). */
export async function loadLocalDevice(user: string): Promise<LocalDevice | null> {
  const entry = await getDevice();
  if (!entry || entry.user !== user) return null;
  const plain = await aeadOpen(entry.wrapKey, fromB64u(entry.sealed.iv, IV_BYTES), fromB64u(entry.sealed.ct), aad(entry.user, entry.id));
  const secrets = JSON.parse(fromUtf8(plain)) as Secrets;
  const record = entry.record as unknown as DeviceRecord;
  const kem = kemKeyPair(fromB64u(secrets.enc, 32));
  const edSeed = fromB64u(secrets.ed, 32);
  const edPub = edPublic(edSeed);
  if (record.enc !== b64u(kem.publicKey) || record.ed !== b64u(edPub) || record.id !== entry.id) throw new FormatError('device record does not match its keys');
  return { user, id: entry.id, record, kem, edSeed, edPub, wrapKey: entry.wrapKey, amk: secrets.amk ? fromB64u(secrets.amk, 32) : null };
}

/** Keep (or forget, with null) the AMK on this device. */
export async function saveAmk(device: LocalDevice, amk: Uint8Array | null, rng: Rng = randomBytes): Promise<void> {
  device.amk = amk ? Uint8Array.from(amk) : null;
  const entry = await getDevice();
  await save(device, entry?.createdAt ?? Date.now(), rng);
}

/** A secret sealed under this device's wrap key (space keys, format §9). */
export async function sealForDevice(device: Pick<LocalDevice, 'wrapKey'>, plain: Uint8Array, label: string, rng: Rng = randomBytes) {
  const iv = rng(IV_BYTES);
  return { iv: b64u(iv), ct: b64u(await aeadSeal(device.wrapKey, iv, plain, L(label))) };
}

export async function openForDevice(device: Pick<LocalDevice, 'wrapKey'>, box: { readonly iv: string; readonly ct: string }, label: string): Promise<Uint8Array> {
  return aeadOpen(device.wrapKey, fromB64u(box.iv, IV_BYTES), fromB64u(box.ct), L(label));
}
