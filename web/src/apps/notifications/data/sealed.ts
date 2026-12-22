// End-to-end items: their detailed text is sealed with the place's push key
// (docs/e2ee-format.md §8) and opened here, on the device. Until it opens, or
// on a device without the key, the row shows the server's general fallback
// ("Aird", "A list reminder is due"). lib/e2ee loads only when a sealed item
// is on screen, so with the e2ee flag off (no item carries `e2e`) nothing
// here runs.
import { signal } from '@preact/signals';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { safePath, type NotificationItem, type SealedText } from './api';

export interface OpenedText {
  readonly title: string;
  readonly body: string;
  readonly url?: string;
}

/** What a row shows for an item: the opened text, or the fallback while it opens or can't. */
export interface ShownText {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  /** null for plain items. */
  readonly sealed: 'opening' | 'opened' | 'locked' | null;
}

type Entry = OpenedText | 'opening' | 'locked';

const opened = signal<ReadonlyMap<string, Entry>>(new Map());
/** How long a sealed item waits for this device's keys to start before showing the fallback. */
export const KEYS_WAIT_MS = 8000;

export function sealedKey(e2e: SealedText): string {
  return `${e2e.space}|${e2e.e}|${e2e.iv}`;
}

function set(key: string, entry: Entry): void {
  const next = new Map(opened.value);
  next.set(key, entry);
  opened.value = next;
}

/** The row's text. Reads the signal, so rows update when an item opens. */
export function shownText(item: NotificationItem): ShownText {
  const fallback = { title: item.title, body: item.body, url: item.url };
  if (!item.e2e) return { ...fallback, sealed: null };
  const entry = opened.value.get(sealedKey(item.e2e));
  if (entry === undefined || entry === 'opening') return { ...fallback, sealed: 'opening' };
  if (entry === 'locked') return { ...fallback, sealed: 'locked' };
  return {
    title: entry.title || item.title,
    body: entry.body,
    url: entry.url ? safePath(entry.url) : item.url,
    sealed: 'opened',
  };
}

function waitForKeys(lib: E2EELib, ms: number): Promise<boolean> {
  const state = lib.e2ee.state;
  if (state.value === 'on') return Promise.resolve(true);
  return new Promise((resolve) => {
    let stop: (() => void) | null = null;
    const timer = setTimeout(() => {
      stop?.();
      resolve(false);
    }, ms);
    stop = state.subscribe((value) => {
      if (value !== 'on') return;
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      resolve(true);
    });
  });
}

interface PushOpener {
  openPush?: (push: SealedText) => Promise<OpenedText>;
}

/** Opens one sealed text with this device's kept push key for its space and epoch. */
async function openWithLib(lib: E2EELib, e2e: SealedText): Promise<OpenedText> {
  const handle = lib.space(e2e.space);
  const direct = (handle as unknown as PushOpener).openPush;
  if (typeof direct === 'function') return direct.call(handle, e2e);
  // lib/e2ee keeps the push key per epoch (format §9) but has no openPush yet (see docs/build-notes/e2ee-built-G.md, Requests).
  const [{ getSpaceKey }, { openPushText }] = await Promise.all([import('@lib/e2ee/store'), import('@lib/e2ee/spaces/sealed')]);
  let entry = await getSpaceKey(e2e.space, e2e.e);
  if (!entry?.push) {
    // Fetches and keeps that epoch's keys (push among them) when this device hasn't yet.
    await handle.fileKey(e2e.e);
    entry = await getSpaceKey(e2e.space, e2e.e);
  }
  if (!entry?.push) throw new Error('no_key');
  const text = await openPushText(entry.push, e2e);
  if (typeof text.title !== 'string' || typeof text.body !== 'string') throw new Error('bad_text');
  return { title: text.title, body: text.body, ...(typeof text.url === 'string' ? { url: text.url } : {}) };
}

let waiting: Promise<boolean> | null = null;

/** Opens the sealed items not tried yet. Safe to call on every render of the list. */
export async function openSealed(items: readonly NotificationItem[], waitMs = KEYS_WAIT_MS): Promise<void> {
  const todo = items.filter((item) => item.e2e && !opened.value.has(sealedKey(item.e2e)));
  if (!todo.length) return;
  for (const item of todo) set(sealedKey(item.e2e!), 'opening');
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    for (const item of todo) set(sealedKey(item.e2e!), 'locked');
    return;
  }
  waiting ??= waitForKeys(lib, waitMs).finally(() => {
    waiting = null;
  });
  if (!(await waiting)) {
    for (const item of todo) set(sealedKey(item.e2e!), 'locked');
    // Opened later, once this device's keys are on (approved, unlocked).
    const stop = lib.e2ee.state.subscribe((value) => {
      if (value !== 'on') return;
      queueMicrotask(() => stop());
      retry(todo);
    });
    return;
  }
  await Promise.all(
    todo.map(async (item) => {
      const e2e = item.e2e!;
      try {
        set(sealedKey(e2e), await openWithLib(lib, e2e));
      } catch {
        set(sealedKey(e2e), 'locked');
      }
    }),
  );
}

function retry(items: readonly NotificationItem[]): void {
  const next = new Map(opened.value);
  for (const item of items) if (item.e2e && next.get(sealedKey(item.e2e)) === 'locked') next.delete(sealedKey(item.e2e));
  opened.value = next;
  void openSealed(items);
}

/** Tests: forget what was opened. */
export function forgetOpened(): void {
  opened.value = new Map();
  waiting = null;
}
