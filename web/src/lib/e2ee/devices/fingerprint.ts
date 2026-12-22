// What a person compares when approving a device (format §3):
//   fingerprint = SHA-256(L('device-fp') || enc || ed)
//   QR          = aird-approve:1:<user>:<deviceId>:<b64u(fingerprint[0..16])>
//   six words   = the first 66 bits as six 11-bit indexes into the BIP-39 list
// The approving device recomputes all of it from the record the server
// serves, so the server can't swap in a key of its own.
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { b64u, concat, equalBytes, FormatError, fromB64u } from '../crypto/bytes';
import { sha256 } from '../crypto/hash';
import { L } from '../crypto/label';
import { E2EEError } from '../errors';
import type { DeviceRecord, PendingDevice } from '../types';

export function deviceFingerprint(record: Pick<DeviceRecord, 'enc' | 'ed'>): Uint8Array<ArrayBuffer> {
  return sha256(concat(L('device-fp'), fromB64u(record.enc), fromB64u(record.ed)));
}

export function approveQr(record: Pick<DeviceRecord, 'user' | 'id' | 'enc' | 'ed'>): string {
  return `aird-approve:1:${record.user}:${record.id}:${b64u(deviceFingerprint(record).subarray(0, 16))}`;
}

/** Six words from the first 66 bits of the fingerprint. */
export function fingerprintWords(fingerprint: Uint8Array): string[] {
  let bits = 0n;
  for (const byte of fingerprint.subarray(0, 9)) bits = (bits << 8n) | BigInt(byte);
  // 72 bits read; keep the top 66.
  bits >>= 6n;
  const out: string[] = [];
  for (let i = 5; i >= 0; i--) out.push(wordlist[Number((bits >> BigInt(i * 11)) & 0x7ffn)]!);
  return out;
}

export interface ParsedQr {
  readonly user: string;
  readonly id: string;
  /** The first 16 bytes of the fingerprint. */
  readonly fp16: Uint8Array;
}

/** The parts of an aird-approve QR string; FormatError when it isn't one. */
export function parseApproveQr(text: string): ParsedQr {
  const match = /^aird-approve:1:([^:\s]+):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{22})$/.exec(text.trim());
  if (!match) throw new FormatError('not an approve code');
  return { user: match[1]!, id: match[2]!, fp16: fromB64u(match[3], 16) };
}

/** Whether a record's fingerprint starts with the QR's 16 bytes. */
export function qrMatches(record: Pick<DeviceRecord, 'enc' | 'ed'>, fp16: Uint8Array): boolean {
  return equalBytes(deviceFingerprint(record).subarray(0, 16), fp16);
}

/** Words typed by a person: lower case, single spaces. */
export function normalizeWords(words: readonly string[]): string[] {
  return words.flatMap((word) => word.toLowerCase().split(/\s+/)).filter(Boolean);
}

export function wordsMatch(record: Pick<DeviceRecord, 'enc' | 'ed'>, words: readonly string[]): boolean {
  const want = fingerprintWords(deviceFingerprint(record));
  const got = normalizeWords(words);
  return got.length === want.length && got.every((word, i) => word === want[i]);
}

/** A pending device as the screens get it, its fingerprint recomputed from the record. */
export function pendingOf(record: DeviceRecord): PendingDevice {
  return {
    id: record.id,
    user: record.user,
    name: record.name,
    platform: record.platform,
    created: record.created,
    fingerprint: b64u(deviceFingerprint(record)),
    record,
  };
}

/**
 * Of `user`'s pending device records, the one a QR code or six words name;
 * null when none. A QR code for someone else is 'not_yours'; one whose
 * fingerprint doesn't match the served record is 'fingerprint_mismatch'.
 */
export function matchPending(user: string, pending: readonly DeviceRecord[], input: { qr?: string; words?: string[] }): PendingDevice | null {
  if (input.qr) {
    const parsed = parseApproveQr(input.qr);
    if (parsed.user !== user) throw new E2EEError('not_yours');
    const record = pending.find((r) => r.id === parsed.id);
    if (!record) return null;
    if (record.user !== user || !qrMatches(record, parsed.fp16)) throw new E2EEError('fingerprint_mismatch');
    return pendingOf(record);
  }
  if (input.words?.length) {
    const record = pending.find((r) => r.user === user && wordsMatch(r, input.words!));
    return record ? pendingOf(record) : null;
  }
  return null;
}

/** Throws 'fingerprint_mismatch' unless `device` is `user`'s and its fingerprint is its record's own. */
export function checkPending(user: string, device: PendingDevice): DeviceRecord {
  const record = device.record;
  if (record.user !== user || record.id !== device.id || !equalBytes(deviceFingerprint(record), fromB64u(device.fingerprint))) {
    throw new E2EEError('fingerprint_mismatch');
  }
  fromB64u(record.enc, 1216);
  return record;
}
