// The background walk that brings this device's search up to date with
// Encrypted storage. A file's words are read on the device that uploads it,
// so every other device walks the person's own folders (from the root down)
// and the folders shared with them ("Shared with you", and their subfolders):
// every file goes in by name, and text files and PDFs by their words too,
// downloaded and decrypted here, one file at a time with a pause between,
// only while the tab is visible and the page is idle. Files renamed or
// deleted elsewhere are put right on the way, and folders that are gone (or
// no longer shared) leave search.
//
// Each folder's rev is remembered once walked, sealed in the index itself
// (lib/e2ee/search/vault.ts), so the next page load skips folders that
// haven't changed and goes on where this one stopped; it goes when the index
// goes (sign-out, a removed device), and then everything is walked again.
import type { ReadonlySignal } from '@preact/signals';
import { decryptRange } from '@lib/e2ee/files/decrypt';
import { cipherSizeOf } from '@lib/e2ee/files/format';
import { readVaultWalk, writeVaultWalk } from '@lib/e2ee/search/vault';
import { e2eeLib, isCode, knownView, listSharedWithMe, me, objectUrl, readFolder, spaceOf, vaultFlag, type FolderView } from './data';
import { docOf, dropGone, hasWords, nameDoc, putDoc, wordsIn } from './feed';
import { ROOT, type FileEntry } from './model';
import { cipherFetcher, keyOf } from './ops';
import { extractText } from './text';

/** Files are read for their words up to this size (a text file's first megabyte counts, whatever its size). */
export const FILE_CAP = 5 * 1024 * 1024;
/** Bytes read for words in one page load at most (the walks of one page share it). */
export const PAGE_CAP = 100 * 1024 * 1024;
/** A text file gives its first megabyte, as on upload (./text). */
const TEXT_READ = 1_000_000;
/** After start-up, before the first walk. */
const SETTLE_MS = 20_000;
/** After each file read. */
const FILE_PAUSE_MS = 1_500;
/** After each folder walked. */
const FOLDER_PAUSE_MS = 400;
/** How often a hidden tab looks again. */
const HIDDEN_MS = 5_000;
/** A page left open walks again this often (new files from other devices). */
const AGAIN_MS = 30 * 60_000;
/** Walks of a folder whose files fail to read before their words are left for when they are opened. */
const TRIES = 3;
/** Names put between two waits for an idle moment. */
const NAMES_PER_BREATH = 25;
/** Answers that mean a folder isn't there for this person on this device (not a passing failure). */
const GONE = ['not_found', 'not_member', 'forbidden', 'no_key'];
const VERSION = 1;

export interface Budget {
  /** Bytes that may still be read for words. */
  left: number;
}

export interface WalkOptions {
  readonly hidden?: () => boolean;
  /** Resolves at an idle moment of the page. */
  readonly idle?: () => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Shared by the walks of one page load (PAGE_CAP). */
  readonly budget?: Budget;
  readonly fileCap?: number;
}

export interface WalkReport {
  /** Folders walked (new, changed or not finished before). */
  readonly walked: number;
  /** Folders unchanged since they were walked. */
  readonly skipped: number;
  /** Documents put by name (new or renamed files). */
  readonly named: number;
  /** Files read for their words. */
  readonly read: number;
  readonly failed: number;
  /** Folders whose documents left search (gone or no longer shared). */
  readonly forgotten: number;
  /** Documents of deleted files that left search. */
  readonly dropped: number;
  /** Every folder was read (only then do unreachable folders leave search). */
  readonly complete: boolean;
}

/** A folder as last walked: its rev, and whether words are still to be read at that rev. */
interface Mark {
  readonly rev: number;
  readonly more?: true;
  readonly tries?: number;
}

interface Progress {
  readonly v: number;
  readonly user: string;
  readonly folders: Record<string, Mark>;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function idleMoment(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 10_000 });
    else setTimeout(resolve, 200);
  });
}

const tabHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Wait until the tab is visible and the page idle; false when stopped meanwhile. */
async function ready(run: { readonly signal: AbortSignal; readonly options: WalkOptions }): Promise<boolean> {
  const hidden = run.options.hidden ?? tabHidden;
  for (;;) {
    while (hidden() && !run.signal.aborted) await (run.options.sleep ?? pause)(HIDDEN_MS);
    if (run.signal.aborted) return false;
    await (run.options.idle ?? idleMoment)();
    if (run.signal.aborted) return false;
    if (!hidden()) return true;
  }
}

const markOf = (value: unknown): Mark | null => {
  const raw = value as Partial<Mark> | null;
  if (!raw || typeof raw.rev !== 'number') return null;
  return { rev: raw.rev, ...(raw.more ? { more: true as const } : {}), ...(typeof raw.tries === 'number' ? { tries: raw.tries } : {}) };
};

async function loadProgress(user: string): Promise<Progress> {
  const kept = (await readVaultWalk().catch(() => null)) as Partial<Progress> | null;
  const folders: Record<string, Mark> = {};
  if (kept?.v === VERSION && kept.user === user && kept.folders && typeof kept.folders === 'object') {
    for (const [key, value] of Object.entries(kept.folders)) {
      const mark = markOf(value);
      if (mark) folders[key] = mark;
    }
  }
  return { v: VERSION, user, folders };
}

const saveProgress = (progress: Progress) => writeVaultWalk(progress).catch(() => false);

/** What is read of a file for its words: a PDF whole, a text file's first megabyte. */
function costOf(entry: FileEntry): number {
  return entry.type === 'application/pdf' ? entry.size : Math.min(entry.size, TEXT_READ);
}

const readable = (entry: FileEntry, cap: number) => hasWords(entry) && costOf(entry) <= cap;

/** A file's words, decrypted here part by part (only the bytes they need). */
async function readWords(view: FolderView, id: string, entry: FileEntry): Promise<string> {
  const length = costOf(entry);
  if (!length) return '';
  const key = await keyOf(view, entry);
  const plain = await decryptRange(cipherFetcher(objectUrl(view.owner, view.folder, id)), cipherSizeOf(entry.size), key, 0, length - 1);
  return extractText(new Blob([plain as Uint8Array<ArrayBuffer>]), entry.type);
}

/** The newest list this tab knows of the folder (the person may rename or delete while the walk goes on). */
function latest(view: FolderView): FolderView {
  const known = knownView(view.owner, view.folder);
  return known && known.rev >= view.rev ? known : view;
}

interface Place {
  readonly owner: string;
  readonly folder: string;
}

const placeKey = (place: Place) => `${place.owner}/${place.folder}`;

function placeOf(key: string): Place {
  const at = key.indexOf('/');
  return { owner: key.slice(0, at), folder: key.slice(at + 1) };
}

/** One walk's state: what it was told, what it found, and the progress it keeps. */
class Walk {
  walked = 0;
  skipped = 0;
  named = 0;
  read = 0;
  failed = 0;
  dropped = 0;
  forgotten = 0;
  /** Every folder could be read (only then do folders it didn't reach leave search). */
  complete = true;
  readonly queue: Place[] = [];
  readonly seen = new Set<string>();
  readonly kept = new Set<string>();
  readonly budget: Budget;
  readonly fileCap: number;
  progress: Progress = { v: VERSION, user: '', folders: {} };

  constructor(
    readonly signal: AbortSignal,
    readonly options: WalkOptions,
  ) {
    this.budget = options.budget ?? { left: PAGE_CAP };
    this.fileCap = options.fileCap ?? FILE_CAP;
  }

  sleep(ms: number): Promise<void> {
    return (this.options.sleep ?? pause)(ms);
  }

  idle(): Promise<void> {
    return (this.options.idle ?? idleMoment)();
  }

  save(): Promise<boolean> {
    return saveProgress(this.progress);
  }

  /** The person's root first, then the folders shared with them (subfolders join as they are read). */
  async begin(): Promise<void> {
    const user = me();
    this.progress = await loadProgress(user);
    this.queue.push({ owner: user, folder: ROOT });
    try {
      for (const row of await listSharedWithMe()) this.queue.push({ owner: row.owner, folder: row.folder });
    } catch {
      this.complete = false;
    }
  }

  /** A file's document by name (new or renamed), keeping its words; a pause for the page now and then. */
  async name(view: FolderView, id: string, entry: FileEntry): Promise<void> {
    if (!(await nameDoc(view, id, entry))) return;
    this.named += 1;
    if (this.named % NAMES_PER_BREATH === 0) await this.idle();
  }

  /** A folder's documents leave search, and its progress goes. */
  async forget(key: string): Promise<void> {
    const { owner, folder } = placeOf(key);
    const lib = await e2eeLib();
    await lib.search.removeSpace(spaceOf(owner, folder)).catch(() => undefined);
    delete this.progress.folders[key];
    this.forgotten += 1;
  }

  /** Folders walked before that this walk didn't reach: gone, or no longer shared. */
  async forgetUnreached(): Promise<void> {
    for (const key of Object.keys(this.progress.folders)) if (!this.kept.has(key)) await this.forget(key);
    await this.save();
  }

  /** A folder's list, or null when it can't be read (gone: its documents leave search). */
  async open(place: Place): Promise<FolderView | null> {
    try {
      return await readFolder(place.owner, place.folder, { fresh: true });
    } catch (error) {
      const key = placeKey(place);
      if (!isCode(error, ...GONE)) this.complete = false;
      else if (this.progress.folders[key]) {
        await this.forget(key);
        await this.save();
      }
      return null;
    }
  }

  report(complete: boolean): WalkReport {
    const { walked, skipped, named, read, failed, forgotten, dropped } = this;
    return { walked, skipped, named, read, failed, forgotten, dropped, complete };
  }
}

type FileStep = 'done' | 'more' | 'failed' | 'stopped';

/** One file's document brought up to date: its name, then its words when it has some to read. */
async function walkFile(walk: Walk, view: FolderView, id: string): Promise<FileStep> {
  const now = latest(view);
  const entry = now.manifest.entries[id];
  if (entry?.kind !== 'file') return 'done';
  const doc = await docOf(now, id);
  const words = doc ? wordsIn(doc) : null;
  if (doc?.title !== entry.name) await walk.name(now, id, entry);
  if (words !== null || !readable(entry, walk.fileCap)) return 'done';
  const cost = costOf(entry);
  // Left for the next page load.
  if (cost > walk.budget.left) return 'more';
  if (!(await ready(walk))) return 'stopped';
  walk.budget.left -= cost;
  try {
    const text = await readWords(now, id, entry);
    const after = latest(now);
    const kept = after.manifest.entries[id];
    if (kept?.kind === 'file') {
      await putDoc(after, id, kept, text);
      walk.read += 1;
    }
    return 'done';
  } catch {
    walk.failed += 1;
    return 'failed';
  } finally {
    await walk.sleep(FILE_PAUSE_MS);
  }
}

/** A folder's files, newest first: names first, then words. */
async function walkFolder(walk: Walk, view: FolderView): Promise<{ more: boolean; failed: number }> {
  walk.dropped += await dropGone(latest(view));
  const ids = Object.entries(view.manifest.entries)
    .flatMap(([id, entry]) => (entry.kind === 'file' ? [{ id, mtime: entry.mtime }] : []))
    .sort((a, b) => b.mtime - a.mtime)
    .map((file) => file.id);
  let more = false;
  let failed = 0;
  for (const id of ids) {
    const step = walk.signal.aborted ? 'stopped' : await walkFile(walk, view, id);
    if (step === 'stopped') return { more: true, failed };
    if (step === 'more') more = true;
    if (step === 'failed') failed += 1;
  }
  return { more, failed };
}

/** A folder's mark after a walk: words left to read (the budget ran out, or reads failed fewer than TRIES walks in a row). */
function nextMark(mark: Mark | undefined, rev: number, result: { more: boolean; failed: number }): Mark {
  const before = mark?.rev === rev ? (mark.tries ?? 0) : 0;
  const tries = result.failed ? before + 1 : 0;
  const more = result.more || (tries > 0 && tries < TRIES);
  return { rev, ...(more ? { more: true as const } : {}), ...(tries ? { tries } : {}) };
}

/** One folder of the queue; false when the walk is stopped. */
async function visit(walk: Walk, place: Place): Promise<boolean> {
  const key = placeKey(place);
  if (walk.seen.has(key)) return true;
  walk.seen.add(key);
  if (!(await ready(walk))) return false;
  const view = await walk.open(place);
  if (!view) return true;
  walk.kept.add(key);
  for (const [id, entry] of Object.entries(view.manifest.entries)) {
    if (entry.kind === 'folder') walk.queue.push({ owner: place.owner, folder: id });
  }
  const mark = walk.progress.folders[key];
  if (mark?.rev === view.rev && !mark.more) {
    walk.skipped += 1;
    return true;
  }
  const result = await walkFolder(walk, view);
  if (walk.signal.aborted) return false;
  walk.walked += 1;
  walk.progress.folders[key] = nextMark(mark, view.rev, result);
  await walk.save();
  await walk.sleep(FOLDER_PAUSE_MS);
  return true;
}

/**
 * Walk Encrypted storage into this device's search: the person's folders
 * from the root down, then the folders shared with them. Resumes from what
 * the last walk on this device kept; stops when `signal` aborts.
 */
export async function walkVault(signal: AbortSignal, options: WalkOptions = {}): Promise<WalkReport> {
  const walk = new Walk(signal, options);
  // Nothing is asked of the server while the tab is hidden.
  if (!(await ready(walk))) return walk.report(false);
  await walk.begin();
  for (let at = 0; at < walk.queue.length; at++) {
    if (!(await visit(walk, walk.queue[at]!))) {
      walk.complete = false;
      break;
    }
  }
  if (walk.complete) await walk.forgetUnreached();
  return walk.report(walk.complete);
}

// --------------------------------------------------------------------------- on this page

let control: AbortController | null = null;
const pageBudget: Budget = { left: PAGE_CAP };

export interface StartOptions extends WalkOptions {
  readonly settleMs?: number;
  readonly againMs?: number;
  /** Tests: told after each walk. */
  readonly onWalk?: (report: WalkReport) => void;
}

/** Resolves once this device's keys are on (or the walk is stopped). */
function whenOn(state: ReadonlySignal<string>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let stop: (() => void) | null = null;
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      stop?.();
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done);
    // subscribe() calls at once with the current state, before `stop` is set: done() runs a moment later.
    stop = state.subscribe((value) => {
      if (value === 'on') queueMicrotask(done);
    });
  });
}

async function keepWalking(signal: AbortSignal, options: StartOptions): Promise<void> {
  const sleep = options.sleep ?? pause;
  await sleep(options.settleMs ?? SETTLE_MS);
  const lib = await e2eeLib();
  while (!signal.aborted) {
    await whenOn(lib.e2ee.state, signal);
    if (signal.aborted) return;
    // Stopped as soon as the keys aren't on any more (locked, removed, signed out).
    const run = new AbortController();
    const stopRun = () => run.abort();
    signal.addEventListener('abort', stopRun);
    const off = lib.e2ee.state.subscribe((value) => {
      if (value !== 'on') run.abort();
    });
    try {
      const report = await walkVault(run.signal, { ...options, budget: options.budget ?? pageBudget });
      options.onWalk?.(report);
    } catch {
      // Tried again at the next walk.
    } finally {
      off();
      signal.removeEventListener('abort', stopRun);
    }
    if (signal.aborted) return;
    // Stopped because the keys went: walk again as soon as they are back.
    if (run.signal.aborted) continue;
    await sleep(options.againMs ?? AGAIN_MS);
  }
}

/**
 * Start the walk on this page, once (the e2ee flag on only): it waits for
 * the page to settle and this device's keys to be on, then walks, and walks
 * again every half hour while the page stays open.
 */
export function startVaultCatchUp(options: StartOptions = {}): boolean {
  if (control || !vaultFlag()) return false;
  const own = new AbortController();
  control = own;
  void keepWalking(own.signal, options).catch(() => undefined);
  return true;
}

/** Stop the walk on this page (it starts again with the next startVaultCatchUp). */
export function stopVaultCatchUp(): void {
  control?.abort();
  control = null;
}

/** Tests: a fresh page budget. */
export function resetCatchUpForTests(): void {
  stopVaultCatchUp();
  pageBudget.left = PAGE_CAP;
}
