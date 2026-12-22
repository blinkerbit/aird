// Tag names, end to end (docs/build-notes/e2ee-built-G.md, "Tags"). Only while the e2ee
// flag is on; with it off nothing here loads lib/e2ee and every answer passes
// through unchanged.
//
// The rule: a personal tag's name is sealed in its owner's own space
// (self:<owner>); a tag shared with people or groups has its own space
// (tag:<id>), whose members are everyone on it, and its name is sealed there
// once that space is end to end (until then it stays readable, so people who
// haven't turned encryption on can still read it). The sealed field is
// `tag:<id>:name`; a new tag, whose id the server picks, is posted with
// `tag:name` and sealed again with its id right after. Every sealed name
// arrives with `nameSpace`; names nobody here can open arrive as fallback
// words (`nameLocked`), never as ciphertext.
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { t, useMe } from '@shell';
import { isSealedName, NEW_NAME_FIELD, nameField, selfSpace, tagSpace } from './sealed';

export { isSealedName, NEW_NAME_FIELD, nameField, selfSpace, tagSpace } from './sealed';

/** What lib/e2ee's openSafe gives for a value it can't open. */
const LOCK = '🔒';

/** The signed-in person, for their own space. */
export const myName = (): string => useMe()?.user.username ?? '';
export const e2eeFlag = (): boolean => useMe()?.flags['e2ee'] === true;

/** lib/e2ee when the flag is on (null otherwise, or when it doesn't load). */
export async function tagsE2EE(): Promise<E2EELib | null> {
  if (!e2eeFlag()) return null;
  try {
    return await loadE2EE();
  } catch {
    return null;
  }
}

const SETTLE_MS = 4000;

/** Wait (a few seconds at most) for lib/e2ee to say whether this device's keys are open. */
async function settled(lib: E2EELib): Promise<void> {
  const state = lib.e2ee.state;
  if (state.value !== 'disabled') return;
  await new Promise<void>((done) => {
    let stop: (() => void) | null = null;
    const timer = setTimeout(() => {
      stop?.();
      done();
    }, SETTLE_MS);
    stop = state.subscribe((value) => {
      if (value === 'disabled') return;
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      done();
    });
  });
}

/** lib/e2ee when this device can seal now: the flag on and its keys open. */
export async function sealer(): Promise<E2EELib | null> {
  const lib = await tagsE2EE();
  if (!lib) return null;
  await settled(lib);
  return lib.e2ee.state.value === 'on' ? lib : null;
}

export interface Opened {
  readonly text: string;
  /** Couldn't be opened here: `text` is the fallback words. */
  readonly locked: boolean;
  /** The field that opened it (tag:<id>:name, or tag:name for a name posted before the tag had an id). */
  readonly field?: string;
}

const opened = new Map<string, string>();

/** Open a sealed value of `space` with the first field that works; plain text comes back as it is. */
export async function openValue(lib: E2EELib | null, space: string | undefined, fields: readonly string[], value: string, fallback: string): Promise<Opened> {
  if (!isSealedName(value)) return { text: value, locked: false };
  if (!lib || !space) return { text: fallback, locked: true };
  for (const field of fields) {
    const key = `${space}\u0000${field}\u0000${value}`;
    const known = opened.get(key);
    if (known !== undefined) return { text: known, locked: false, field };
    try {
      const text = await lib.openSafe(lib.space(space), field, value);
      if (text && text !== LOCK) {
        opened.set(key, text);
        return { text, locked: false, field };
      }
    } catch {
      // Not a space this device knows: the next field, then the fallback.
    }
  }
  return { text: fallback, locked: true };
}

/** A tag's name, opened here. */
export async function openName(lib: E2EELib | null, id: number, name: string, space: string | undefined, fallback = t('tags.e2e.lockedName')): Promise<Opened> {
  return openValue(lib, space, [nameField(id), NEW_NAME_FIELD], name, fallback);
}

/** Tests: forget opened names. */
export function forgetOpened(): void {
  opened.clear();
}

export interface NameTarget {
  /** The space to seal in, or null: send the name readable (people on it haven't all turned encryption on). */
  readonly space: string | null;
  /** False when the server couldn't be asked: change nothing. */
  readonly sure: boolean;
}

/**
 * Where a name goes now: a personal tag's in your own space, a shared tag's in
 * its tag:<id> space once that is end to end (made so here when everyone on it
 * is on), else readable. A new tag (no id yet) always starts in your own space.
 */
export async function nameTarget(lib: E2EELib, id: number | null, shared: boolean): Promise<NameTarget> {
  // ensure() asks the server afresh, and makes epoch 1 when everyone in the space is on.
  const space = lib.space(id !== null && shared ? tagSpace(id) : selfSpace(myName()));
  try {
    return { space: (await space.ensure()) ? space.id : null, sure: true };
  } catch {
    return { space: null, sure: false };
  }
}

/** `name` sealed for `target` (field tag:<id>:name, or tag:name before the tag has an id). */
export async function sealName(lib: E2EELib, id: number | null, name: string, target: NameTarget): Promise<{ readonly name: string; readonly nameSpace?: string }> {
  if (!target.space) return { name };
  const sealed = await lib.space(target.space).seal(id === null ? NEW_NAME_FIELD : nameField(id), name);
  return { name: sealed, nameSpace: target.space };
}
