// End-to-end lists on this device (docs/build-notes/e2ee-built-E.md). A list is the space
// list:<id>; the server keeps its sealed fields as given:
//
//   title                 the list's title
//   notes                 the list's description
//   item:<itemId>:text    a line's text
//   item:<itemId>:notes   a line's notes
//   item:<itemId>:labels  a line's labels, sealed as canon(JSON) and sent as a one-element list
//   event:title           a meeting on the list (the server makes its id)
//
// The engine keeps records as the server sends them (sealed). The page opens
// values here, once per value for the tab: `shown()` answers at once from
// what is open (and re-renders the reader when more opens); this device's
// own writes are remembered as they are sealed, so they never wait.
//
// lib/e2ee is loaded only when there is something sealed to open or to seal.
import { signal } from '@preact/signals';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { useMe } from '@shell';

export const TITLE_FIELD = 'title';
export const NOTES_FIELD = 'notes';
export const EVENT_TITLE_FIELD = 'event:title';
export const itemField = (itemId: string, part: 'text' | 'notes' | 'labels') => `item:${itemId}:${part}`;
export const listSpace = (listId: string) => `list:${listId}`;
/** A comment's body on an end-to-end list (docs/planner-api.md §4). */
export const commentField = (commentId: string) => `comment:${commentId}`;

const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
/** What openSafe gives for a value this device can't open. */
export const LOCKED = '🔒';
/** How long to wait for this page's keys to start before a value shows as locked. */
const SETTLE_MS = 8_000;

/** A sealed field (`e2e1.<epoch>.<iv>.<ct>`). */
export function looksSealed(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

/** The e2ee flag, as /api/me says (nothing here runs without it). */
export function e2eeFlag(): boolean {
  return useMe()?.flags['e2ee'] === true;
}

/** The planner flag, as /api/me says (task fields, roles, comments, calendar titles). */
export function plannerOn(): boolean {
  return useMe()?.flags['planner'] === true;
}

let settling: Promise<void> | null = null;

function settle(lib: E2EELib): Promise<void> {
  settling ??= new Promise<void>((done) => {
    let stop: (() => void) | null = null;
    const finish = () => {
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      done();
    };
    const timer = setTimeout(finish, SETTLE_MS);
    stop = lib.e2ee.state.subscribe((state) => {
      if (state !== 'disabled') finish();
    });
  });
  return settling;
}

/** lib/e2ee once this page's keys have started; null with the flag off or when it won't load. */
export async function settledLib(): Promise<E2EELib | null> {
  if (!e2eeFlag()) return null;
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    return null;
  }
  if (lib.e2ee.state.value === 'disabled') await settle(lib);
  return lib;
}

/** lib/e2ee when this device holds keys; null otherwise. */
export async function keysOn(): Promise<E2EELib | null> {
  const lib = await settledLib();
  return lib?.e2ee.state.value === 'on' ? lib : null;
}

// --------------------------------------------------------------------------- opened values

/** Sealed text → its plain text (or LOCKED), for the whole tab. A new map when something opens. */
const opened = signal<ReadonlyMap<string, string>>(new Map());
const opening = new Set<string>();
let queue: { space: string; field: string; sealed: string; json: boolean }[] = [];
/** The pass opening what is queued (it takes what is queued meanwhile too); null when none runs. */
let flushing: Promise<void> | null = null;
/** Called with every value opened here (the search index listens). */
const listeners = new Set<(space: string, field: string, plain: string) => void>();

export function onOpened(listener: (space: string, field: string, plain: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** This device sealed `sealed` from `plain`: show it without opening it again. */
export function remember(sealed: string, plain: string): void {
  if (opened.peek().get(sealed) === plain) return;
  opened.value = new Map(opened.peek()).set(sealed, plain);
}

type Job = (typeof queue)[number];

/** One value opened: its plain text (JSON text for labels), or LOCKED. */
async function openJob(lib: E2EELib | null, job: Job): Promise<string> {
  if (lib?.e2ee.state.value !== 'on') return LOCKED;
  try {
    const handle = lib.space(job.space);
    return job.json ? JSON.stringify(await handle.openJSON<unknown>(job.field, job.sealed)) : await handle.open(job.field, job.sealed);
  } catch {
    return LOCKED;
  }
}

async function drain(): Promise<void> {
  while (queue.length) {
    const batch = queue;
    queue = [];
    const lib = await settledLib();
    const next = new Map(opened.peek());
    for (const job of batch) {
      const plain = await openJob(lib, job);
      opening.delete(job.sealed);
      next.set(job.sealed, plain);
      if (plain !== LOCKED) for (const listener of listeners) listener(job.space, job.field, plain);
    }
    opened.value = next;
  }
}

/**
 * Open what is queued. A pass already running is waited for (it takes the
 * new jobs too), so several openNow at once each get their value.
 */
function flush(): Promise<void> {
  flushing ??= drain().finally(() => {
    flushing = null;
  });
  return flushing;
}

function ask(space: string, field: string, sealed: string, json: boolean): void {
  if (opening.has(sealed)) return;
  opening.add(sealed);
  queue.push({ space, field, sealed, json });
  queueMicrotask(() => void flush());
}

/**
 * The value to show: `value` itself when it isn't sealed, its plain text once
 * open, '' while it opens, LOCKED when this device can't open it. Reading it
 * in a component re-renders the component when the value opens.
 */
export function shown(space: string, field: string, value: string): string {
  if (!looksSealed(value)) return value;
  const got = opened.value.get(value);
  if (got !== undefined) return got;
  ask(space, field, value, false);
  return '';
}

/** A line's labels: plain labels as they are; sealed ones (a one-element list) opened as a list. */
export function shownLabels(space: string, field: string, labels: readonly string[]): readonly string[] {
  if (labels.length !== 1 || !looksSealed(labels[0])) return labels;
  const sealed = labels[0];
  const got = opened.value.get(sealed);
  if (got === undefined) {
    ask(space, field, sealed, true);
    return [];
  }
  if (got === LOCKED) return [];
  try {
    const parsed: unknown = JSON.parse(got);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Every value opened so far: a new map each time more open. Read it where
 * opened words are worked out ahead of a render (a memo's inputs), so they are
 * worked out again once more have opened.
 */
export function openedValues(): ReadonlyMap<string, string> {
  return opened.value;
}

/** Whether a sealed value is known to be closed to this device. */
export function isLocked(value: unknown): boolean {
  return looksSealed(value) && opened.value.get(value) === LOCKED;
}

/** Open a value now (outside a component): plain text, or LOCKED. */
export async function openNow(space: string, field: string, value: string): Promise<string> {
  if (!looksSealed(value)) return value;
  const got = opened.peek().get(value);
  if (got !== undefined) return got;
  ask(space, field, value, false);
  await flush();
  return opened.peek().get(value) ?? LOCKED;
}

/** Tests and sign-out: forget everything opened. */
export function forgetOpened(): void {
  opened.value = new Map();
  opening.clear();
  queue = [];
  settling = null;
}
