// JMAP PatchObject (RFC 8620 §5.3), used for every source's updates: keys are
// paths ("keywords/$seen", "mailboxIds/abc", "title"), "/" separates levels,
// "~1" and "~0" escape "/" and "~", and null removes the property.
//
// Records are never mutated: patching copies each object along the path.

export type Patch = Readonly<Record<string, unknown>>;

export function splitPath(path: string): string[] {
  return path.split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value at a patch path, or undefined when absent. */
export function valueAt(record: unknown, path: string): unknown {
  let node: unknown = record;
  for (const part of splitPath(path)) {
    if (!isObject(node)) return undefined;
    node = node[part];
  }
  return node;
}

function setIn(node: unknown, parts: readonly string[], value: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = isObject(node) ? { ...node } : {};
  const [head, ...rest] = parts;
  if (head === undefined) return copy;
  if (rest.length === 0) {
    if (value === null) delete copy[head];
    else copy[head] = value;
    return copy;
  }
  copy[head] = setIn(copy[head], rest, value);
  return copy;
}

/** The record with the patch applied. */
export function applyPatch<T extends object>(record: T, patch: Patch): T {
  let next: Record<string, unknown> = { ...(record as Record<string, unknown>) };
  for (const [path, value] of Object.entries(patch)) next = setIn(next, splitPath(path), value);
  return next as T;
}

/** The patch that undoes `patch` on `record` (taken before applying it). */
export function inversePatch(record: unknown, patch: Patch): Record<string, unknown> {
  const inverse: Record<string, unknown> = {};
  for (const path of Object.keys(patch)) inverse[path] = valueAt(record, path) ?? null;
  return inverse;
}

/** JSON-equal (plain data only: objects, arrays, strings, numbers, booleans, null). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((key) => sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** Top-level properties a patch touches (what to refetch when checking for conflicts). */
export function patchedProperties(patch: Patch): string[] {
  return [...new Set(Object.keys(patch).map((path) => splitPath(path)[0] ?? path))];
}
