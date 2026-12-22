// startE2EE (docs/e2ee-api.md §2.1): reads /api/keys/me, opens this device's
// keys and moves the state to off, locked, pending or on. While pending it
// asks again every 15 seconds and on each 'keys' live event, so approval from
// another device shows up by itself. A removed device clears everything and
// says so (./removed): the screens show "This device was removed".
import { getMe, isStatus, onDeviceRemoved, serverCode, setRequestDevice } from '../api';
import { e2eeFlags, e2eeUser, E2EEUnavailable, e2eeHttp } from '../config';
import { loadLocalDevice, type LocalDevice } from '../devices/local';
import { followKeysTopic, onKeysEvent } from '../live';
import { isE2EEError } from '../errors';
import { getDevice, wipeStore } from '../store';
import type { MeInfo } from '../types';
import { becomeOn, deviceAmk } from './open';
import { noteRemoved, readRemoved, type RemovedHow } from './removed';
import { clearSession, currentDevice, currentSession, meSignal, setLocalDevice, setSession, stateSignal } from './session';

export const PENDING_POLL_MS = 15_000;

let starting: Promise<void> | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let offKeys: (() => void) | null = null;
const rotateHooks = new Set<() => void>();
const removedHooks = new Set<() => void>();
const openHooks = new Set<(me: MeInfo) => void>();

/** Told when the server says the account needs rotating (account/rotate listens). */
export function onRotateNeeded(listener: () => void): () => void {
  rotateHooks.add(listener);
  return () => {
    rotateHooks.delete(listener);
  };
}

/**
 * Told each time /me was read and the account is open on this device: once
 * it is 'on' after start, then after every refresh (the admin lock syncs then).
 */
export function onAccountRefreshed(listener: (me: MeInfo) => void): () => void {
  openHooks.add(listener);
  return () => {
    openHooks.delete(listener);
  };
}

/** Told when this device's keys are cleared (removed elsewhere). */
export function onDeviceCleared(listener: () => void): () => void {
  removedHooks.add(listener);
  return () => {
    removedHooks.delete(listener);
  };
}

function signedIn(): string | null {
  try {
    e2eeHttp();
  } catch (error) {
    if (error instanceof E2EEUnavailable) return null;
    throw error;
  }
  return e2eeFlags()?.['e2ee'] === false ? null : e2eeUser();
}

/**
 * This device was removed: delete its keys and everything kept (format §9),
 * in memory too. `how` notes it for the screens (null: say nothing).
 */
export async function forgetThisDevice(how: RemovedHow | null = 'elsewhere'): Promise<void> {
  const device = currentSession()?.device ?? currentDevice();
  const user = device?.user ?? e2eeUser();
  for (const hook of [...removedHooks]) hook();
  currentSession()?.amk.fill(0);
  device?.amk?.fill(0);
  device?.edSeed.fill(0);
  setSession(null);
  setLocalDevice(null);
  setRequestDevice(null);
  await wipeStore();
  if (how && user) noteRemoved(user, how);
}

function watchPending(): void {
  clearTimeout(pendingTimer);
  if (stateSignal.value !== 'pending') return;
  pendingTimer = setTimeout(() => {
    void refreshState().catch(() => undefined).finally(watchPending);
  }, PENDING_POLL_MS);
}

/** Open the account with this active device's keys; 'locked' when they don't open (key_change is thrown on). */
async function openHere(user: string, device: LocalDevice, me: MeInfo): Promise<boolean> {
  const open = currentSession();
  if (open && open.user === user && open.keyring.newestGen === me.gen) {
    stateSignal.value = 'on';
    return true;
  }
  try {
    const { amk, keyring } = await deviceAmk(user, device, me);
    await becomeOn(user, device, amk, keyring);
    return true;
  } catch (error) {
    setSession(null);
    stateSignal.value = 'locked';
    // Keys that don't match the published account: say so (startE2EE rejects); nothing was kept.
    if (isE2EEError(error) && error.code === 'key_change') throw error;
    return false;
  }
}

async function applyMe(me: MeInfo, user: string): Promise<void> {
  if (me.state !== 'on') {
    setSession(null);
    stateSignal.value = 'off';
    return;
  }
  const device = currentDevice();
  const mine = device && me.thisDevice?.id === device.id ? me.thisDevice : null;
  if (!device || !mine) {
    setSession(null);
    stateSignal.value = 'locked';
    return;
  }
  if (mine.state === 'removed') {
    await forgetThisDevice();
    stateSignal.value = 'locked';
    return;
  }
  if (mine.state === 'pending') {
    setSession(null);
    stateSignal.value = 'pending';
    watchPending();
    return;
  }
  if (!(await openHere(user, device, me))) return;
  if (me.rotateNeeded) for (const hook of [...rotateHooks]) hook();
  for (const hook of [...openHooks]) {
    try {
      hook(me);
    } catch {
      // One listener's failure stays its own.
    }
  }
}

/** Ask the server again and move the state on (also after a 'keys' event). */
export async function refreshState(): Promise<MeInfo | null> {
  const user = signedIn();
  if (!user) {
    stateSignal.value = 'disabled';
    return null;
  }
  let me: MeInfo;
  try {
    me = await getMe();
  } catch (error) {
    const code = serverCode(error);
    if (code === 'disabled' || isStatus(error, 404)) {
      stateSignal.value = 'disabled';
      return null;
    }
    if (code !== 'device_removed') throw error;
    await forgetThisDevice();
    me = await getMe();
  }
  meSignal.value = me;
  await applyMe(me, user);
  return me;
}

async function run(): Promise<void> {
  const user = signedIn();
  if (!user) {
    stateSignal.value = 'disabled';
    return;
  }
  readRemoved(user);
  onDeviceRemoved(() => {
    void forgetThisDevice().then(() => refreshState()).catch(() => undefined);
  });
  followKeysTopic();
  offKeys?.();
  offKeys = onKeysEvent(() => {
    if (stateSignal.value === 'pending' || stateSignal.value === 'locked') void refreshState().catch(() => undefined);
  });
  let device = null;
  try {
    device = await loadLocalDevice(user);
  } catch {
    device = null;
  }
  if (!device) {
    const kept = await getDevice().catch(() => undefined);
    // Someone else's keys (they didn't sign out properly) never stay.
    if (kept && kept.user !== user) await wipeStore();
  }
  setLocalDevice(device);
  setRequestDevice(device);
  await refreshState();
}

/** Called once after sign-in; calling it again while it runs gives the same promise. */
export function startE2EE(): Promise<void> {
  starting ??= run().finally(() => {
    starting = null;
  });
  return starting;
}

/** Stop polling and listening (sign-out). */
export function stopStart(): void {
  clearTimeout(pendingTimer);
  offKeys?.();
  offKeys = null;
  onDeviceRemoved(null);
  clearSession();
}
