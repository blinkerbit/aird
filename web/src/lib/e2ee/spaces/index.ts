// space(id): one handle per space for the whole tab (docs/e2ee-api.md §2.3),
// plus isSealed and openSafe. Chat registers where its legacy keys come from
// (setLegacyKeySource, ./legacy) so epoch 1 seals the old conversation key as
// epoch 0; every handle looks it up when it makes epoch 1.
import { E2EEError } from '../errors';
import type { SpaceHandle } from '../types';
import { isSealed } from './sealed';
import { Space, type SpaceOptions } from './space';

export { isSealed } from './sealed';
export { Space, type SpaceOptions } from './space';
export { needsLegacySource, setLegacyKeySource, type LegacyKeySource } from './legacy';

const handles = new Map<string, Space>();

const SPACE_ID = /^[a-z][a-z0-9]{0,15}:[^\s]{1,400}$/;

/** The handle for a space (`kind:id`); the same object every time for the same id. */
export function space(id: string, options?: SpaceOptions): Space & SpaceHandle {
  if (!SPACE_ID.test(id)) throw new E2EEError('not_member', `e2ee: not a space id: ${id}`);
  let handle = handles.get(id);
  if (!handle) {
    handle = new Space(id, options ?? {});
    handles.set(id, handle);
  } else if (options) {
    handle.options = { ...handle.options, ...options };
  }
  return handle;
}

/** v unchanged when it isn't sealed (plain spaces, old rows), '🔒' when it can't be opened. */
export async function openSafe(handle: SpaceHandle, field: string, v: string | null | undefined): Promise<string> {
  if (v === null || v === undefined) return '';
  if (!isSealed(v)) return v;
  try {
    return await handle.open(field, v);
  } catch {
    return '🔒';
  }
}

/** Every handle made so far (the grants worker, a live event). */
export function knownSpaces(): readonly Space[] {
  return [...handles.values()];
}

/** Sign-out: forget every space. */
export function forgetSpaces(): void {
  for (const handle of handles.values()) handle.forget();
  handles.clear();
}
