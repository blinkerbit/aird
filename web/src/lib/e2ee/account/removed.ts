// "This device was removed from your account". Noted when the server says so
// (a 401 device_removed, or /api/keys/me listing this device as removed) and
// when this device leaves at sign-out. The note stays in this tab
// (lib/storage, session) for the signed-in person until they choose to set
// the device up again or it is approved again, so the key screens can still
// say what happened after a reload, or after SSO signs the browser straight
// back in as a new device. It holds no key material, only who, how and when,
// and it goes with the tab.
import { signal, type ReadonlySignal } from '@preact/signals';
import { readStored, removeStored, writeStored } from '@lib/storage';

/** 'elsewhere': another device (or the inactive sweep) removed it; 'here': this browser signed out or removed itself. */
export type RemovedHow = 'elsewhere' | 'here';

export interface RemovedNote {
  readonly user: string;
  readonly how: RemovedHow;
  readonly at: number;
}

export const REMOVED_KEY = 'e2ee.removed';

const note = signal<RemovedNote | null>(null);
export const removedSignal: ReadonlySignal<RemovedNote | null> = note;

function valid(value: unknown): value is RemovedNote {
  if (!value || typeof value !== 'object') return false;
  const { user, how, at } = value as Partial<RemovedNote>;
  return typeof user === 'string' && !!user && (how === 'elsewhere' || how === 'here') && typeof at === 'number';
}

export function noteRemoved(user: string, how: RemovedHow): void {
  const next: RemovedNote = { user, how, at: Date.now() };
  writeStored(REMOVED_KEY, next, 'session');
  note.value = next;
}

/** At start: the note this tab keeps for `user` (one left by someone else is dropped). */
export function readRemoved(user: string): void {
  const kept = readStored<unknown>(REMOVED_KEY, 'session');
  if (valid(kept) && kept.user === user) {
    note.value = kept;
    return;
  }
  if (kept !== undefined) removeStored(REMOVED_KEY, 'session');
  note.value = null;
}

/** The person moved on: they chose to set the device up again, or it was approved. */
export function clearRemoved(): void {
  removeStored(REMOVED_KEY, 'session');
  note.value = null;
}
