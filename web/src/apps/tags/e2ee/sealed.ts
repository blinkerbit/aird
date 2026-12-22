// The shape of sealed tag names, without lib/e2ee or the shell: what
// data/api.ts checks before it loads the code that opens or seals them.
import type { Items, Overview } from '../data/api';

/** The sealed-field pattern (docs/e2ee-format.md §6.1). */
const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
/** Field of a name posted before the tag had an id. */
export const NEW_NAME_FIELD = 'tag:name';

export const isSealedName = (value: unknown): value is string => typeof value === 'string' && SEALED.test(value);
export const nameField = (id: number): string => `tag:${id}:name`;
export const selfSpace = (user: string): string => `self:${user}`;
export const tagSpace = (id: number): string => `tag:${id}`;

/** Whether the overview has a name to open (or fallback words to show). */
export function overviewSealed(raw: Overview): boolean {
  return raw.tags.some((tag) => isSealedName(tag.name)) || raw.shared.some((tag) => tag.nameLocked === true || isSealedName(tag.name));
}

/** Whether a tag's items have a name or title to open. */
export function itemsSealed(raw: Items): boolean {
  const titled = [...raw.polls, ...raw.lists, ...raw.meetings, ...(raw.lines ?? [])];
  return raw.tag.nameLocked === true || isSealedName(raw.tag.name) || titled.some((item) => isSealedName(item.title) || isSealedName(item.list));
}
