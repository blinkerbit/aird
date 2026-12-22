// Meetings end to end, on the device (docs/build-notes/e2ee-built-G.md "Meetings"). A
// meeting is the space meet:<id>; its title is sealed there as field 'title'
// and the server keeps it as given. Everything else (times, people, the link)
// stays readable, and calendars and email guests get only "Aird meeting".
//
// lib/e2ee is loaded only when there is a sealed title to open, or something
// to seal, and only while the e2ee flag is on: with it off nothing here runs.
// Opened titles are kept for the tab (sealed text → title) and put in the
// on-device search index (kind 'meet').
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import type { SealedPush } from '@lib/e2ee/types';
import { t, useMe } from '@shell';
import { meetingHref } from './format';

/** The sealed field name of a meeting's title (docs/e2ee-api.md §5). */
export const TITLE_FIELD = 'title';
const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
/** openSafe's answer for a value this device can't open. */
const CANT_OPEN = '🔒';
/** How long to wait for the keys to start on this page (the keys section's always-on part starts them). */
const SETTLE_MS = 8_000;

export function meetSpace(id: string): string {
  return `meet:${id}`;
}

/** A sealed field (`e2e1.<epoch>.<iv>.<ct>`). */
export function looksSealed(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

/** The e2ee flag, as /api/me says. */
export function e2eeFlag(): boolean {
  return useMe()?.flags['e2ee'] === true;
}

/** The fields every meeting carries for end-to-end (see toMeeting). */
export interface SealedFields {
  readonly title: string;
  /** The title is sealed (end-to-end). */
  readonly e2e: boolean;
  /** The sealed text as the server has it, '' for a plain title. */
  readonly sealedTitle: string;
  /** Sealed, and this device couldn't open it. */
  readonly locked: boolean;
}

let settling: Promise<void> | null = null;

/** Wait (once per tab, at most SETTLE_MS) for the keys to leave 'disabled'. */
function settle(lib: E2EELib): Promise<void> {
  settling ??= new Promise<void>((done) => {
    let stop: (() => void) | null = null;
    const finish = () => {
      clearTimeout(timer);
      // subscribe() calls back at once; stop on the next turn.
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

/** lib/e2ee once this page's keys have started: null with the flag off or when it won't load. */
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

/** lib/e2ee when this device holds keys ('on'); null otherwise. */
export async function keysOn(): Promise<E2EELib | null> {
  const lib = await settledLib();
  return lib?.e2ee.state.value === 'on' ? lib : null;
}

const opened = new Map<string, string>();
const indexed = new Set<string>();

/** This device sealed `sealed` from `title` (no need to open it again). */
export function rememberOpened(sealed: string, title: string): void {
  opened.set(sealed, title);
}

/** Tests: forget opened titles. */
export function forgetOpened(): void {
  opened.clear();
  indexed.clear();
  settling = null;
}

function index(lib: E2EELib, meeting: { readonly id: string; readonly createdAt?: string }, title: string): void {
  const key = `${meeting.id}|${title}`;
  if (indexed.has(key)) return;
  indexed.add(key);
  const at = Date.parse(meeting.createdAt ?? '');
  void lib.search
    .put({ id: meetSpace(meeting.id), space: meetSpace(meeting.id), kind: 'meet', title, text: title, at: Number.isFinite(at) ? at : Date.now(), url: meetingHref(meeting.id) })
    .catch(() => indexed.delete(key));
}

/** A meeting with its title opened (unchanged when it isn't sealed). */
async function openWith<T extends SealedFields & { readonly id: string; readonly createdAt?: string }>(lib: E2EELib | null, meeting: T): Promise<T> {
  const sealed = meeting.title;
  if (!looksSealed(sealed)) return meeting;
  let title = opened.get(sealed);
  if (title === undefined && lib) {
    title = await lib.openSafe(lib.space(meetSpace(meeting.id)), TITLE_FIELD, sealed);
    if (title === CANT_OPEN) title = undefined;
    else opened.set(sealed, title);
  }
  if (title === undefined) return { ...meeting, title: t('meet.e2e.locked'), e2e: true, sealedTitle: sealed, locked: true };
  if (lib) index(lib, meeting, title);
  return { ...meeting, title, e2e: true, sealedTitle: sealed, locked: false };
}

/** Meetings with their sealed titles opened on this device; lib/e2ee loads only when one is sealed. */
export async function openTitles<T extends SealedFields & { readonly id: string; readonly createdAt?: string }>(items: readonly T[]): Promise<T[]> {
  if (!items.some((meeting) => looksSealed(meeting.title))) return [...items];
  const lib = await settledLib();
  return Promise.all(items.map((meeting) => openWith(lib, meeting)));
}

export async function openTitle<T extends SealedFields & { readonly id: string; readonly createdAt?: string }>(meeting: T): Promise<T> {
  const [one] = await openTitles([meeting]);
  return one ?? meeting;
}

/** The sealed push for "<name> started the meeting", or undefined (plain meeting, no keys, any failure). */
export async function startedPush(meeting: { readonly id: string; readonly e2e?: boolean; readonly joinPath?: string }, title: string, me: string): Promise<SealedPush | undefined> {
  if (!meeting.e2e) return undefined;
  try {
    const lib = await keysOn();
    if (!lib) return undefined;
    return await lib.space(meetSpace(meeting.id)).sealPush({ title, body: t('meet.e2e.startedPush', { name: me }), ...(meeting.joinPath ? { url: meeting.joinPath } : {}) });
  } catch {
    return undefined;
  }
}
