// Saving tag names end to end: a new or renamed name is sealed before it is
// sent, and after a save the name is put where it belongs now (sealed with the
// tag's id, in the tag's own space once that is end to end, readable while some
// people on a shared tag haven't turned encryption on). Without the flag, or on
// a device whose keys aren't open, changes go as they are.
import type { MyTag, Overview, TagChange } from '../data/api';
import { isSealedName, NEW_NAME_FIELD, nameTarget, sealer, sealName, tagSpace } from './names';

type Sharing = Pick<MyTag, 'people' | 'groups'>;

/** Whether the tag has people or groups once `change` is saved. */
export function sharedAfter(tag: Sharing | null, change: Pick<TagChange, 'people' | 'groups'>): boolean {
  const people = change.people ?? tag?.people ?? [];
  const groups = change.groups ?? (tag?.groups ?? []).map((group) => group.id);
  return people.length > 0 || groups.length > 0;
}

/** `change` with its name sealed where it goes (unchanged without a name, the flag or keys). */
export async function sealChange(tag: MyTag | null, change: TagChange): Promise<TagChange> {
  if (change.name === undefined) return change;
  const lib = await sealer();
  if (!lib) return change;
  const target = await nameTarget(lib, tag?.id ?? null, sharedAfter(tag, change));
  if (!target.sure) return change;
  return { ...change, ...(await sealName(lib, tag?.id ?? null, change.name, target)) };
}

export interface Settle extends Sharing {
  readonly id: number;
  /** Its name, readable. */
  readonly name: string;
  /** Whether the server holds it sealed, and where. */
  readonly sealed: boolean;
  readonly nameSpace: string | undefined;
  readonly nameReseal: boolean | undefined;
  /** Sealed without the id (tag:name): just made, or opened with that field. */
  readonly fresh?: boolean;
}

/** A saved tag as the server answered it, for settleName. */
export function settleOf(saved: MyTag, name: string, fresh = false): Settle {
  return { id: saved.id, people: saved.people, groups: saved.groups ?? [], name, sealed: isSealedName(saved.name), nameSpace: saved.nameSpace, nameReseal: saved.nameReseal, fresh };
}

/**
 * Put a tag's name where it belongs now; `send` makes the change (PATCH).
 * Gives back the server's answer to that change, or null when nothing needed doing.
 */
export async function settleName(what: Settle, send: (id: number, change: TagChange) => Promise<MyTag>): Promise<MyTag | null> {
  const lib = await sealer();
  if (!lib) return null;
  const target = await nameTarget(lib, what.id, sharedAfter(what, {}));
  if (!target.sure) return null;
  if (what.sealed && (what.nameSpace ?? null) === target.space && !what.fresh && !what.nameReseal) return null;
  if (!what.sealed && target.space === null) return null;
  try {
    return await send(what.id, await sealName(lib, what.id, what.name, target));
  } catch {
    // The next visit to Tags tries again.
    return null;
  }
}

const tried = new Set<number>();
/** At most this many names are put right per visit. */
const PASS_MAX = 10;

/**
 * Your tags whose names aren't where they belong (sealed before the tag had an
 * id, or in your own space while shared, or readable while its space is now end
 * to end), put right in the background. True when something changed.
 */
export async function resealPass(opened: Overview, send: (id: number, change: TagChange) => Promise<MyTag>): Promise<boolean> {
  const due = opened.tags.filter((tag) => {
    if (tag.locked || tried.has(tag.id)) return false;
    if (tag.nameReseal || tag.sealedField === NEW_NAME_FIELD) return true;
    return !tag.sealed && sharedAfter(tag, {});
  });
  if (!due.length) return false;
  const lib = await sealer();
  if (!lib) return false;
  let changed = false;
  for (const tag of due.slice(0, PASS_MAX)) {
    tried.add(tag.id);
    if (!tag.sealed) {
      // A readable shared name is sealed once its space is end to end; until then it stays as it is.
      const space = lib.space(tagSpace(tag.id));
      if (!(await space.ensure().catch(() => false))) continue;
    }
    const what: Settle = {
      id: tag.id,
      people: tag.people,
      groups: tag.groups ?? [],
      name: tag.name,
      sealed: tag.sealed === true,
      nameSpace: tag.nameSpace,
      nameReseal: tag.nameReseal,
      fresh: tag.sealedField === NEW_NAME_FIELD,
    };
    changed = (await settleName(what, send)) !== null || changed;
  }
  return changed;
}

/** Tests: try every tag again. */
export function forgetTried(): void {
  tried.clear();
}
