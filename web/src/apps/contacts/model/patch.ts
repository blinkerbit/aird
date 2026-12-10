// The smallest JMAP patch from a card as it was to the card as edited, so a
// save sends only what changed and never drops fields Contacts doesn't show.
import { pathKey } from './card';

/** Set by the server; never sent back. */
const SERVER_SET = new Set(['id', 'created', 'updated', 'blobId']);

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (!sameValue(a[key], b[key])) return false;
  return true;
}

function diffInto(patch: Record<string, unknown>, prefix: string, before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>, depth: number): void {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (depth === 0 && SERVER_SET.has(key)) continue;
    const old = before[key];
    const next = after[key];
    if (sameValue(old, next)) continue;
    const path = `${prefix}${pathKey(key)}`;
    if (next === undefined) patch[path] = null;
    else if (depth < 1 && isPlainObject(old) && isPlainObject(next)) diffInto(patch, `${path}/`, old, next, depth + 1);
    else patch[path] = next;
  }
}

/** JMAP PatchObject turning `before` into `after`: changed map entries one by one, removed ones as null. */
export function diffCard(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  diffInto(patch, '', before, after, 0);
  return patch;
}
