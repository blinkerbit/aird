// Device signatures on chat messages (format §6.2): the sending device signs
// L('msg|' + space + '|' + e + '|' + iv + '|' + ct) with its Ed25519 key, and
// readers check it with that device's key from the verified key log. A device
// that has since been removed still checks for what it sent before its
// removal; anything it "sent" after is flagged, since its key may be in
// someone else's hands.
import { edSignRaw, edVerifyRaw } from '../crypto/sign';
import { L } from '../crypto/label';
import { requireSession } from '../account/session';
import { person } from '../people';
import type { DeviceRecord } from '../types';

export interface DeviceLookup {
  readonly record: DeviceRecord;
  readonly ed: Uint8Array;
  readonly state: 'active' | 'removed';
  /** When it was removed (ms; 0 when the server and log don't say), null while active. */
  readonly removedAt: number | null;
}

/**
 * One of `user`'s devices, active or removed, from their verified key log
 * (null when unknown, or when their keys don't check). Asks again once
 * when the cached answer doesn't know the device (it may be new).
 */
export async function deviceOf(user: string, deviceId: string): Promise<DeviceLookup | null> {
  for (const fresh of [false, true]) {
    const them = await person(user, { fresh });
    if (them.state !== 'on' || them.broken) return null;
    const active = them.devices.get(deviceId);
    if (active) return { record: active.record, ed: active.ed, state: 'active', removedAt: null };
    const removed = them.removed.get(deviceId);
    if (removed) return { record: removed.record, ed: removed.ed, state: 'removed', removedAt: removed.removedAt };
  }
  return null;
}

export interface SignedMessage {
  readonly space: string;
  readonly e: number;
  readonly iv: string;
  readonly ct: string;
}

const messageBytes = (m: SignedMessage) => L(`msg|${m.space}|${m.e}|${m.iv}|${m.ct}`);

/** This device's signature for a message it sends: the meta's `dev` and `sig`. */
export function signMessage(m: SignedMessage): { dev: string; sig: string } {
  const { device } = requireSession();
  return { dev: device.id, sig: edSignRaw(device.edSeed, messageBytes(m)) };
}

/**
 * - 'ok': signed by that device of `user`, which was active when the message was sent;
 * - 'after_removal': a good signature, but the message is newer than the device's removal
 *   ("sent after this device was removed");
 * - 'bad': the signature doesn't check;
 * - 'unknown': no such device in `user`'s verified log (or their keys don't check);
 * - 'key_change': `user`'s keys changed and this device hasn't accepted it yet.
 * `at` is when the message was sent (ms).
 */
export type MessageVerdict = 'ok' | 'after_removal' | 'bad' | 'unknown' | 'key_change';

export async function checkMessageSig(input: SignedMessage & { user: string; dev: string; sig: string; at: number }): Promise<MessageVerdict> {
  const device = await deviceOf(input.user, input.dev);
  if (!device) return 'unknown';
  if (!edVerifyRaw(device.ed, messageBytes(input), input.sig)) return 'bad';
  if ((await person(input.user)).change) return 'key_change';
  if (device.state === 'removed' && input.at >= device.removedAt!) return 'after_removal';
  return 'ok';
}
