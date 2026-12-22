// The account as this tab holds it: the signals screens watch (e2ee.state,
// e2ee.me, e2ee.deviceId) and, once unlocked, the AMK and the opened keyring,
// in memory only.
import { signal } from '@preact/signals';
import { E2EEError } from '../errors';
import type { LocalDevice } from '../devices/local';
import type { E2EEState, MeInfo } from '../types';
import type { Keyring } from './keyring';

export const stateSignal = signal<E2EEState>('disabled');
export const meSignal = signal<MeInfo | null>(null);
export const deviceIdSignal = signal<string | null>(null);

export interface OpenSession {
  readonly user: string;
  readonly device: LocalDevice;
  amk: Uint8Array;
  keyring: Keyring;
}

let open: OpenSession | null = null;
let localDevice: LocalDevice | null = null;

export function setSession(next: OpenSession | null): void {
  open = next;
  if (next) localDevice = next.device;
}

/** The unlocked account; E2EEError('locked') when this device can't use keys yet. */
export function requireSession(): OpenSession {
  if (!open || stateSignal.value !== 'on') throw new E2EEError('locked');
  return open;
}

export function currentSession(): OpenSession | null {
  return open;
}

export function setLocalDevice(device: LocalDevice | null): void {
  localDevice = device;
  deviceIdSignal.value = device?.id ?? null;
}

export function currentDevice(): LocalDevice | null {
  return localDevice;
}

/** Forget everything in memory (sign-out, device removed). */
export function clearSession(): void {
  open?.amk.fill(0);
  open = null;
  localDevice = null;
  stateSignal.value = 'disabled';
  meSignal.value = null;
  deviceIdSignal.value = null;
}
