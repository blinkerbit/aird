// Sealed titles in references (end-to-end encryption; docs/build-notes/e2ee-built-G.md
// "References"). The server passes a sealed title on as it is stored, with
// where it opens beside it:
//
//   { kind: 'list', name: 'k7f3qz', title: 'e2e1.3.…', space: 'list:abc', field: 'title', … }
//
// and the device opens it here: chips, peeks, the large view, "Linked from"
// and the /r/ page show '…' until it opens, then the title, or '🔒' when this
// device has no key for it. An opened title is also put in the device's
// encrypted search (kind 'refs'), so references are found by their titles.
//
//   const entry = useOpenedRef(token);            // useResolvedRef, with the title opened
//   const item = withOpenedTitle(resolved);       // outside a hook (still re-renders a component that reads it)
//   const shown = openedText(place);              // any {title, space, field} ("Linked from" places)
//   const copy = await openSharedCopy(share);     // a read-only copy sealed to its place's key
//
// lib/e2ee is loaded only when there is something sealed to open, so plain
// references never pull crypto into a page.
import { signal, type Signal } from '@preact/signals';
import { WORDS, type RefToken, type ResolvedRef } from '@contracts/refs';
import { useResolvedRef, type RefEntry } from '@lib/refs/resolve';
import { loadE2EE, type E2EELib } from '../e2ee/lib';

/** The sealed-field form (docs/e2ee-format.md §6.1); the same pattern as lib/e2ee's, kept here so plain pages load no crypto. */
export const SEALED_PATTERN = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
/** Shown while a sealed title opens. */
export const OPENING = '…';
/** Shown when this device can't open it (no key yet, or not a member any more). */
export const LOCKED = '🔒';
/** How long to wait for this device's keys to be ready before showing the lock. */
export const READY_WAIT_MS = 10_000;
/** Line titles: the first line, at most this long (as the server cuts plain ones). */
const LINE_MAX = 200;

export interface SealedWhere {
  readonly space: string;
  readonly field: string;
}

/** Anything with a title that may be sealed: a resolved reference, a "Linked from" place, a hub row. */
export interface MaybeSealed {
  readonly title?: string | null;
  readonly space?: unknown;
  readonly field?: unknown;
}

export function isSealedText(value: unknown): value is string {
  return typeof value === 'string' && SEALED_PATTERN.test(value);
}

/** Where a sealed title opens, or null when the title isn't sealed (or the answer doesn't say). */
export function sealedWhere(item: MaybeSealed | null | undefined): SealedWhere | null {
  if (!item || !isSealedText(item.title)) return null;
  const { space, field } = item;
  return typeof space === 'string' && space.includes(':') && typeof field === 'string' && field ? { space, field } : null;
}

interface SearchDoc {
  readonly id: string;
  readonly kind: string;
  readonly url: string;
}

const slots = new Map<string, Signal<string | null>>();

function keyOf(where: SealedWhere, sealed: string): string {
  return `${where.space}|${where.field}|${sealed}`;
}

/** A line's text opens whole; its title is the first line. */
function shape(field: string, text: string): string {
  if (!/^item:.+:text$/.test(field)) return text;
  const first = text.trim().split('\n', 1)[0] ?? '';
  return first.length > LINE_MAX ? `${first.slice(0, LINE_MAX - 1)}…` : first;
}

/** Wait (a while) for this device's keys: true once the state is 'on'. */
function whenOn(lib: E2EELib, waitMs: number): Promise<boolean> {
  const state = lib.e2ee.state;
  if (state.value === 'on') return Promise.resolve(true);
  if (state.value === 'off') return Promise.resolve(false);
  return new Promise((done) => {
    let stop: (() => void) | null = null;
    const timer = setTimeout(() => {
      stop?.();
      done(false);
    }, waitMs);
    stop = state.subscribe((value) => {
      if (value !== 'on') return;
      clearTimeout(timer);
      // subscribe() calls back at once; stop on the next turn, when `stop` is set.
      queueMicrotask(() => stop?.());
      done(true);
    });
  });
}

async function openInto(slot: Signal<string | null>, where: SealedWhere, sealed: string, doc: SearchDoc | null): Promise<void> {
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    slot.value = LOCKED;
    return;
  }
  if (!(await whenOn(lib, READY_WAIT_MS))) {
    slot.value = LOCKED;
    // Keys may come later (approved on another device): open it then.
    const stop = lib.e2ee.state.subscribe((value) => {
      if (value !== 'on') return;
      queueMicrotask(() => stop());
      void openInto(slot, where, sealed, doc);
    });
    return;
  }
  let text: string;
  try {
    text = await lib.openSafe(lib.space(where.space), where.field, sealed);
  } catch {
    text = LOCKED;
  }
  slot.value = text === LOCKED ? LOCKED : shape(where.field, text);
  if (text !== LOCKED && doc && slot.value) {
    const title = slot.value;
    void Promise.resolve()
      .then(() => lib.search.put({ id: doc.id, space: where.space, kind: doc.kind, title, text: title, at: Date.now(), url: doc.url }))
      .catch(() => undefined);
  }
}

/** The opened text of a sealed value (null while it opens); one opening per value for the whole tab. */
export function openSealed(where: SealedWhere, sealed: string, doc: SearchDoc | null = null): Signal<string | null> {
  const key = keyOf(where, sealed);
  let slot = slots.get(key);
  if (!slot) {
    slot = signal<string | null>(null);
    slots.set(key, slot);
    void openInto(slot, where, sealed, doc);
  }
  return slot;
}

/** What to show for a title that may be sealed: itself, '…' while it opens, the opened text, or '🔒'. */
export function openedText(item: MaybeSealed | null | undefined, doc: SearchDoc | null = null): string {
  const title = item?.title ?? '';
  if (!isSealedText(title)) return title;
  const where = sealedWhere(item);
  if (!where) return LOCKED;
  return openSealed(where, title, doc).value ?? OPENING;
}

/**
 * The same as openedText, for code that isn't rendering (mail compose, the
 * command bar): resolves once the title has opened, with the opened text, or
 * LOCKED when this device can't open it. A plain title resolves at once,
 * without loading lib/e2ee.
 */
export function openTitle(item: MaybeSealed | null | undefined, doc: SearchDoc | null = null): Promise<string> {
  const title = item?.title ?? '';
  if (!isSealedText(title)) return Promise.resolve(title);
  const where = sealedWhere(item);
  if (!where) return Promise.resolve(LOCKED);
  const slot = openSealed(where, title, doc);
  if (slot.value !== null) return Promise.resolve(slot.value);
  return new Promise((done) => {
    let stop: (() => void) | null = null;
    stop = slot.subscribe((value) => {
      if (value === null) return;
      // subscribe() calls back at once; stop on the next turn, when `stop` is set.
      queueMicrotask(() => stop?.());
      done(value);
    });
  });
}

/** *item* with its title opened, waiting for it (see openTitle). */
export async function withOpenedTitleNow<T extends ResolvedRef>(item: T): Promise<T> {
  if (!isSealedText(item.title)) return item;
  return { ...item, title: await openTitle(item, searchDocOf(item)) };
}

function searchDocOf(item: ResolvedRef): SearchDoc {
  return { id: `refs:${item.kind}:${item.name}`, kind: 'refs', url: `/r/${WORDS[item.kind]}/${item.name}` };
}

/** *item* with its title opened (the same object when nothing is sealed). */
export function withOpenedTitle<T extends ResolvedRef>(item: T): T {
  if (!isSealedText(item.title)) return item;
  return { ...item, title: openedText(item, searchDocOf(item)) };
}

/** A resolver entry with its title opened. */
export function openedEntry(entry: RefEntry): RefEntry {
  const item = entry.value;
  if (!item || !isSealedText(item.title)) return entry;
  return { ...entry, value: withOpenedTitle(item) };
}

/** useResolvedRef, with a sealed title opened on this device. */
export function useOpenedRef(token: RefToken | null): RefEntry {
  return openedEntry(useResolvedRef(token));
}

// ---- read-only copies (ref_shares) sealed to their place's key ----------------------------------

export interface SharedCopy {
  readonly id: string;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly space?: string;
  readonly field?: string;
  readonly [key: string]: unknown;
}

/**
 * A share (GET /api/refs/shares/<id>) with its snapshot opened: the same
 * object when it isn't sealed. A sealed one is `{e2e, files?, start?}`; the
 * opened snapshot is the plain shape (mail, event, contact) with the plain
 * parts kept. Rejects when this device can't open it.
 */
export async function openSharedCopy<T extends SharedCopy>(share: T): Promise<T> {
  const sealed = share.snapshot['e2e'];
  if (!isSealedText(sealed) || typeof share.space !== 'string' || typeof share.field !== 'string') return share;
  const lib = await loadE2EE();
  const opened = await lib.space(share.space).openJSON<Record<string, unknown>>(share.field, sealed);
  const plain = Object.fromEntries(Object.entries(share.snapshot).filter(([key]) => key !== 'e2e'));
  return { ...share, snapshot: { ...opened, ...plain } };
}

/** The epoch a sealed value was made in (`e2e1.<e>.…`). */
function epochOf(sealed: string): number {
  return Number(sealed.split('.')[1]);
}

/**
 * A copied attachment of a sealed share: its bytes are a §7 file object under
 * the place's file key at the snapshot's epoch (the browser that shared it
 * encrypted it with `encryptFile(file, await space(place).fileKey(e))`).
 */
export async function openSharedFile(share: SharedCopy, cipher: Blob, type = 'application/octet-stream'): Promise<Blob> {
  const sealed = share.snapshot['e2e'];
  if (typeof share.space !== 'string' || !isSealedText(sealed)) return cipher;
  const lib = await loadE2EE();
  return lib.decryptBlob(cipher, await lib.space(share.space).fileKey(epochOf(sealed)), type);
}

/** Tests: forget every opened value. */
export function forgetOpened(): void {
  slots.clear();
}
