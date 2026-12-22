// End-to-end tag names for the shell's tag field (docs/build-notes/e2ee-built-G.md "Tags"),
// loaded by parts/tags.tsx only while the e2ee flag is on. A personal tag's
// name is sealed in its owner's own space (self:<owner>) as field
// `tag:<id>:name` (or `tag:name`, for a tag sealed before it had an id); a
// shared tag's in tag:<id>. Names are opened here, so a typed name is matched
// against what they say (never against ciphertext), and a new tag is made with
// its name sealed, never as a readable duplicate.
import { getEngine } from '@engine';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';

/** The sealed-field form (docs/e2ee-format.md §6.1). */
const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
/** A tag created before its id is known is sealed with this field, then again with its id. */
const NEW_FIELD = 'tag:name';
/** What a name nobody here can open shows. */
export const LOCKED_NAME = '🔒 Tag';

export interface RawTag {
  readonly id: number;
  readonly name: string;
  readonly nameSpace?: string;
  readonly nameField?: string;
}

export interface OpenedTag {
  readonly id: number;
  readonly name: string;
  /** This device can't open its name (it can't be chosen by name, and duplicates can't be checked). */
  readonly locked?: true;
}

export function isSealedName(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

async function keysOn(): Promise<E2EELib | null> {
  try {
    const lib = await loadE2EE();
    return lib.e2ee.state.value === 'on' ? lib : null;
  } catch {
    return null;
  }
}

async function openOne(lib: E2EELib | null, tag: RawTag): Promise<OpenedTag> {
  if (!isSealedName(tag.name)) return { id: tag.id, name: tag.name };
  if (lib && tag.nameSpace) {
    const space = lib.space(tag.nameSpace);
    for (const field of [tag.nameField ?? `tag:${tag.id}:name`, NEW_FIELD]) {
      try {
        return { id: tag.id, name: await space.open(field, tag.name) };
      } catch {
        // the other field, then the lock
      }
    }
  }
  return { id: tag.id, name: LOCKED_NAME, locked: true };
}

/** The person's tags with sealed names opened on this device (locked ones marked). */
export async function openNames(tags: readonly RawTag[]): Promise<OpenedTag[]> {
  const lib = tags.some((tag) => isSealedName(tag.name)) ? await keysOn() : null;
  return Promise.all(tags.map((tag) => openOne(lib, tag)));
}

/**
 * A new personal tag with its name sealed in the person's own space, or null
 * when this device can't seal (keys not open): the caller then makes it as
 * before, and the server refuses a readable name where the space is end to end.
 */
export async function createSealed(name: string, username: string): Promise<OpenedTag | null> {
  const lib = username ? await keysOn() : null;
  if (!lib) return null;
  const where = `self:${username}`;
  const space = lib.space(where);
  if (!(await space.ensure().catch(() => false))) return null;
  const http = getEngine().http;
  const made = await http.post<{ readonly id: number }>('/api/next/tags', { name: await space.seal(NEW_FIELD, name), nameSpace: where });
  const id = Number(made.id);
  try {
    // Sealed again with its id; until then readers open it with `tag:name`.
    await http.patch(`/api/next/tags/${id}`, { name: await space.seal(`tag:${id}:name`, name), nameSpace: where });
  } catch {
    // The Tags page's reseal pass puts it right later.
  }
  return { id, name };
}
