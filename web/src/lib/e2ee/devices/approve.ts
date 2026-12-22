// Approving devices (format §3): a new device shows a QR code and six words
// (requestApproval); a device that is already on finds it from either
// (findPending), recomputing the fingerprint from the record the server serves
// and refusing a mismatch, then signs its cert and wraps the AMK for it
// (approve). Removing a device is followed by an account rotation.
import { approveDevice, deleteDevice } from '../api';
import { e2eeUser } from '../config';
import { E2EEError } from '../errors';
import type { PendingDevice } from '../types';
import { deviceCert, deviceWrap, ensureLocalDevice, registerDevice } from '../account/open';
import { rotateNow } from '../account/rotate';
import { currentDevice, requireSession, stateSignal } from '../account/session';
import { freshMe } from '../account/setup';
import { forgetThisDevice, refreshState } from '../account/start';
import { approveQr, checkPending, deviceFingerprint, fingerprintWords, matchPending } from './fingerprint';

/** This device asks to be approved: registers it if needed and gives what to show. */
export async function requestApproval(): Promise<{ qr: string; words: string[] }> {
  const user = e2eeUser();
  if (!user) throw new E2EEError('disabled');
  const me = await freshMe();
  if (me.state !== 'on') throw new E2EEError('no_unlock', 'e2ee: encryption is not on for this account');
  const device = await ensureLocalDevice(user);
  await registerDevice(device, me);
  if (stateSignal.value !== 'on') await refreshState().catch(() => undefined);
  return { qr: approveQr(device.record), words: fingerprintWords(deviceFingerprint(device.record)) };
}

/** The pending device a QR code or six words name, checked against its served keys; null when none. */
export async function findPending(input: { qr?: string; words?: string[] }): Promise<PendingDevice | null> {
  const { user } = requireSession();
  const me = await freshMe();
  const pending = (me.devices ?? []).filter((d) => d.state === 'pending' && d.record).map((d) => d.record!);
  return matchPending(user, pending, input);
}

/** Sign the device's cert and wrap the AMK for it. */
export async function approve(device: PendingDevice): Promise<void> {
  const session = requireSession();
  // The fingerprint is checked again from the record itself, not trusted from the caller.
  const record = checkPending(session.user, device);
  await approveDevice(record.id, deviceCert(session.keyring.newest(), record), await deviceWrap(session.user, record, session.amk));
  void freshMe().catch(() => undefined);
}

/** Remove a device; the account then rotates in the background. Removing this one clears it. */
export async function removeDevice(id: string): Promise<void> {
  await deleteDevice(id);
  if (id === currentDevice()?.id) {
    await forgetThisDevice('here');
    await refreshState().catch(() => undefined);
    return;
  }
  void freshMe().catch(() => undefined);
  if (stateSignal.value === 'on') {
    void rotateNow().catch((error: unknown) => {
      console.warn('aird e2ee: rotation after removing a device failed (the next start tries again)', error);
    });
  }
}
