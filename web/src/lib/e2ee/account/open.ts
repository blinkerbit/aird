// Opening the account on this device: the keyring from an AMK, this device
// made and registered when needed, its cert and AMK wrap sent when it approves
// itself, and the switch to 'on'. Shared by start, setup and every unlock.
// Every keyring opened from an AMK is checked against the published account
// (./check) before anything is approved or kept.
import { approveDevice, postDevice, setRequestDevice } from '../api';
import { FormatError, fromB64u } from '../crypto/bytes';
import { unwrap, wrap } from '../crypto/kem';
import { hsign } from '../crypto/sign';
import { e2eeDeviceName } from '../config';
import { createLocalDevice, loadLocalDevice, saveAmk, type LocalDevice } from '../devices/local';
import { guessDeviceName } from '../devices/name';
import { E2EEError } from '../errors';
import type { DeviceRecord, HybridSig, MeInfo, Wrap } from '../types';
import { checkOwnKeyring } from './check';
import { Keyring, openKeyring, type GenKeys } from './keyring';
import { currentDevice, setLocalDevice, setSession, stateSignal } from './session';
import { amkContext } from './unlocks';

const openedListeners = new Set<() => void>();

/** Told each time the account opens on this device (the grants worker starts then). */
export function onOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => {
    openedListeners.delete(listener);
  };
}

/** The keyring the AMK opens, unchecked; it must be the generation the server says is current. */
async function openOnly(user: string, amk: Uint8Array, me: MeInfo): Promise<Keyring> {
  if (!me.keyring) throw new E2EEError('locked');
  const keyring = new Keyring(await openKeyring(amk, me.keyring, user));
  if (typeof me.gen === 'number' && keyring.newestGen !== me.gen) throw new FormatError('keyring generation does not match the account');
  return keyring;
}

/** The keyring the AMK opens, checked against the published account (E2EEError 'key_change' if it isn't). */
export async function openWithAmk(user: string, amk: Uint8Array, me: MeInfo): Promise<Keyring> {
  const keyring = await openOnly(user, amk, me);
  await checkOwnKeyring(user, keyring, me);
  return keyring;
}

/** This browser's device for `user`, made the first time. */
export async function ensureLocalDevice(user: string): Promise<LocalDevice> {
  let device = currentDevice();
  if (device?.user !== user) device = null;
  if (!device) {
    try {
      device = await loadLocalDevice(user);
    } catch {
      device = null; // unreadable: start over with a new device
    }
  }
  device ??= await createLocalDevice(user, { name: e2eeDeviceName() ?? guessDeviceName() });
  setLocalDevice(device);
  setRequestDevice(device);
  return device;
}

/** Tell the server about this device if it doesn't know it yet (it is then pending). */
export async function registerDevice(device: LocalDevice, me: MeInfo | null): Promise<void> {
  if (me?.thisDevice?.id === device.id && me.thisDevice.state !== 'removed') return;
  const answer = await postDevice(device.record);
  if (answer?.id && answer.id !== device.id) throw new FormatError('the server gave this device another id');
}

export function deviceCert(keys: GenKeys, record: DeviceRecord): HybridSig {
  return hsign(keys.sign, 'device', record);
}

export function deviceWrap(user: string, record: DeviceRecord, amk: Uint8Array): Promise<Wrap> {
  return wrap(fromB64u(record.enc), amk, amkContext(user, 'device', record.id));
}

/** The AMK this device holds: kept locally, or opened from its wrap on the server (after a rotation). */
export async function deviceAmk(user: string, device: LocalDevice, me: MeInfo): Promise<{ amk: Uint8Array; keyring: Keyring }> {
  let opened: { amk: Uint8Array; keyring: Keyring } | null = null;
  if (device.amk) {
    try {
      opened = { amk: device.amk, keyring: await openOnly(user, device.amk, me) };
    } catch {
      // Stale after a rotation elsewhere: use the server's wrap.
    }
  }
  if (!opened) {
    const served = me.thisDevice?.wrap ?? me.devices?.find((d) => d.id === device.id)?.wrap;
    if (!served) throw new E2EEError('locked');
    const amk = await unwrap(device.kem.secretKey, served, amkContext(user, 'device', device.id));
    opened = { amk, keyring: await openOnly(user, amk, me) };
  }
  await checkOwnKeyring(user, opened.keyring, me);
  return opened;
}

/** The account is open here: keep the AMK on the device and switch to 'on'. */
export async function becomeOn(user: string, device: LocalDevice, amk: Uint8Array, keyring: Keyring): Promise<void> {
  await saveAmk(device, amk);
  setSession({ user, device, amk: Uint8Array.from(amk), keyring });
  stateSignal.value = 'on';
  for (const listener of [...openedListeners]) {
    try {
      listener();
    } catch {
      // One listener's failure stays its own.
    }
  }
}

/** A device that unlocked with the kit, a passphrase or a passkey certifies itself (format §3). */
export async function selfApprove(user: string, amk: Uint8Array, me: MeInfo, via?: 'passphrase' | 'kit' | 'passkey'): Promise<void> {
  const keyring = await openWithAmk(user, amk, me);
  const device = await ensureLocalDevice(user);
  await registerDevice(device, me);
  const keys = keyring.newest();
  await approveDevice(device.id, deviceCert(keys, device.record), await deviceWrap(user, device.record, amk), via);
  await becomeOn(user, device, amk, keyring);
}
