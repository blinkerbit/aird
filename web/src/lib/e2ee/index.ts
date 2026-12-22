// End-to-end encryption for the web app: the public surface of lib/e2ee
// (docs/e2ee-api.md §2, with the additions in docs/build-notes/e2ee-built-B.md "API
// changes"). Always loaded on demand (`import('@lib/e2ee')`), never from the
// shell's first chunk. The bytes are in docs/e2ee-format.md.
import type { ReadonlySignal } from '@preact/signals';
import { onOpened } from './account/open';
import { rotateNow } from './account/rotate';
import { currentDevice, deviceIdSignal, meSignal, requireSession, stateSignal } from './account/session';
import { onAccountRefreshed, onDeviceCleared, onRotateNeeded, stopStart } from './account/start';
import { syncAdminLockAfter } from './account/adminlock';
import { clearRemoved, noteRemoved, removedSignal, type RemovedNote } from './account/removed';
import { leaveDevice, onDeviceRemoved, setRequestDevice } from './api';
import { e2eeUser } from './config';
import { loadLocalDevice } from './devices/local';
import { clearSignCache } from './crypto/sign';
import { b64u as b64 } from './crypto/bytes';
import { plainSizeOf } from './files/format';
import { startGrants, stopGrants } from './grants';
import { stopKeysTopic } from './live';
import { forgetPeople, person } from './people';
import { safetyId, safetyNumberOf } from './people/safety';
import { forgetSearchKeys } from './search';
import { forgetSpaces } from './spaces';
import { wipeStore } from './store';
import { stopHeavy } from './worker-client';
import { runMigrations, stopMigrations } from './migrate';
import { forgetAllStreams } from './stream';
import type { E2EEState, MeInfo } from './types';

export type * from './types';
export type { RemovedHow, RemovedNote } from './account/removed';
export { configureE2EE, type E2EEConfig, type E2EEHttp, type E2EELive } from './config';
export { E2EEError, isE2EEError, type E2EEErrorCode } from './errors';

// ---- §2.1 state --------------------------------------------------------------

export const e2ee: {
  state: ReadonlySignal<E2EEState>;
  me: ReadonlySignal<MeInfo | null>;
  deviceId: ReadonlySignal<string | null>;
  /** Set when this device was removed (its keys are gone from this browser), until it is set up again. */
  removed: ReadonlySignal<RemovedNote | null>;
} = {
  state: stateSignal,
  me: meSignal,
  deviceId: deviceIdSignal,
  removed: removedSignal,
};

/** "Set this device up again": the removed screen's note goes; approving it as a new device follows. */
export function forgetRemoved(): void {
  clearRemoved();
}

export { startE2EE } from './account/start';

// ---- §2.2 setup, unlock, devices ---------------------------------------------

export { setUp, resetAccount, newRecoveryKit, setPassphrase, addPasskey, kitBlob, openKitBlob, emailKit, kitTextFor } from './account/setup';
export { confirmKitWord } from './account/kit';
export { unlockWithPassphrase, unlockWithPasskey, unlockWithKit } from './account/unlock';
export { passkeyPrfSupported } from './account/passkey';
export { rotateNow } from './account/rotate';
export { requestApproval, findPending, approve, removeDevice } from './devices/approve';
export { acceptKeyChange, keyChanges, person } from './people';
export type { Person } from './people';
export { signAsMe, checkSignedBy } from './account/signed';

// ---- admin recovery for managed accounts (docs/e2ee-admin-recovery.md §6; format §3.2) ----
// The types (AdminKeyRecord, AdminKey, Recovery) come with ./types above.

export { syncAdminLock, type AdminLockSync } from './account/adminlock';
export { createAdminKey } from './account/adminkey';
export { openRecovery } from './account/recover';

/** Whether `user` has turned end-to-end encryption on (their checked keys; rejects when they can't be fetched). */
export async function isOn(user: string): Promise<boolean> {
  return (await person(user)).state === 'on';
}
export { deviceOf, signMessage, checkMessageSig, type DeviceLookup, type MessageVerdict, type SignedMessage } from './devices/messages';

/** The safety number with `user` (format §4); digits '' when they haven't turned encryption on. */
export async function safetyNumber(user: string): Promise<{ digits: string; qr: string; changed: boolean }> {
  const session = requireSession();
  const first = session.keyring.gen(session.keyring.plain.gens[0]!.gen)!;
  const mine = safetyId(session.user, { ed: b64(first.pub.ed), pq: b64(first.pub.pq) });
  const them = await person(user, { fresh: true });
  if (them.state !== 'on' || !them.identity) return { digits: '', qr: '', changed: false };
  return { ...safetyNumberOf(mine, safetyId(user, them.identity)), changed: them.change !== null };
}


const LEAVE_TIMEOUT_MS = 4000;

/** Best effort: this device removes itself on the server (no rotation); offline or refused, sign-out goes on. True when the server removed it. */
async function leaveServer(): Promise<boolean> {
  let device = currentDevice();
  try {
    const user = e2eeUser();
    if (!device && user) device = await loadLocalDevice(user);
    if (!device) return false;
    setRequestDevice(device);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), LEAVE_TIMEOUT_MS);
    });
    const left = await Promise.race([leaveDevice(device.id).then(() => true, () => false), late]);
    clearTimeout(timer);
    return left;
  } catch {
    // Not configured, no device kept, or the store can't be read: nothing to tell the server.
    return false;
  }
}

/**
 * Everything this tab holds that opens encrypted things, besides the session
 * and the database: the moving and the grants stop; the service worker
 * forgets its streams' file keys; cached space keys, people, search keys and
 * signing keys go; the worker ends. A removed device and sign-out both run it.
 */
function dropKeys(): void {
  stopMigrations();
  stopGrants();
  forgetAllStreams();
  forgetSpaces();
  forgetPeople();
  forgetSearchKeys();
  clearSignCache();
  stopHeavy();
}

/**
 * Sign-out: tell the server this device is leaving (DELETE
 * /api/keys/devices/<id>?leaving=1, device-signed, best effort), then stop
 * everything and delete what this browser keeps. When the server removed it,
 * this tab notes so (./account/removed; a note from removing this device in
 * Profile just before stays): if SSO signs the person straight back in, the
 * key screens say this device was removed and offer to set it up again.
 */
export async function signOutClear(): Promise<void> {
  const user = e2eeUser();
  // Requests still out may come back 401 device_removed once the server has it: that is this sign-out, not a removal.
  onDeviceRemoved(null);
  const left = await leaveServer();
  dropKeys();
  stopStart();
  stopKeysTopic();
  setRequestDevice(null);
  await wipeStore();
  if (left && user) noteRemoved(user, 'here');
}

// The account opening here starts the grants worker and moves what is left of the person's plain data;
// a rotation the server asks for runs once.
onOpened(startGrants);
// This browser holds keys again (approved as a new device): a removed note is old news.
onOpened(clearRemoved);
onOpened(() => {
  void runMigrations();
});
onRotateNeeded(() => {
  void rotateNow().catch((error: unknown) => {
    console.warn('aird e2ee: account rotation failed (tried again at the next start)', error);
  });
});
onDeviceCleared(dropKeys);
// Each time the account is open here after reading /me: add or swap the admin lock of a managed account, silently.
onAccountRefreshed((me) => {
  void syncAdminLockAfter(me).catch((error: unknown) => {
    console.warn('aird e2ee: adding the admin lock failed (tried again at the next refresh)', error);
  });
});

// ---- §2.3 spaces ---------------------------------------------------------------

export { space, openSafe, isSealed, setLegacyKeySource } from './spaces';
export type { Space, SpaceOptions } from './spaces';

// ---- §2.4 files ----------------------------------------------------------------

export { encryptFile } from './files/encrypt';
export { decryptRange, decryptBlob, fileKeyOf, decipher, decipherBlob, type DecipherRead, type FetchCipher } from './files/decrypt';
export { SEG, parseHeader, HEADER_BYTES, cipherSizeOf, type FileHeader } from './files/format';
export { makeThumb, cleanPhoto } from './files/image';
export { openStream, forgetAllStreams, type StreamSource, type OpenStream } from './stream';

export function plainSize(cipherSize: number): number {
  return plainSizeOf(cipherSize);
}

// ---- §2.5 search -----------------------------------------------------------------

export { search } from './search';

// ---- for sections: signed requests to the routes lib/e2ee doesn't wrap ------------

export { keysRequest, deviceHeaders } from './api';

// ---- moving a person's plain data (format §11) --------------------------------------

export { registerMigrations, runMigrations, stopMigrations, migrationStatus, type Migration, type MigrateContext, type MigrationStatus, type RunOptions } from './migrate';
