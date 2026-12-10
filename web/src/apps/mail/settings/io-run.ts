// The jobs behind Settings → Import and export.
//
// Import: a file's messages are uploaded and imported a batch at a time,
// paced to Stalwart's hourly upload limit (1,000 files or 50 MB an hour; a
// 429 still waits for as long as the server says). Each message is counted
// on its own: one the server turns down is listed, not counted as imported,
// and choosing the same file again tries those again, then carries on.
//
// Export: a folder, all mail, or the whole account, a page of messages at a
// time, each message written to the file as soon as it has downloaded, so the
// mailbox is never held in memory.
import type { MessageKey } from '@contracts/ui';
import { getEngine, isEngineError, isTransient } from '@engine';
import { readStored, removeStored, writeStored } from '@lib/storage';
import { t } from '@shell';
import { mailboxName, mailboxPath, type MailboxSet } from '../data/mailboxes';
import type { Mailbox } from '../data/types';
import { csvLine, type ExportMessage, type MailFileMessage } from '../workers/mail-io';
import type { MailTagDef } from './defs';

export interface Progress {
  readonly label: string;
  readonly done: number;
  readonly total: number;
  /** Waiting for the server's upload limit until then. */
  readonly waitingUntil?: number;
}

export const IMPORTED = '$imported';
export const IMPORT_BATCH = 25;
const PROGRESS_KEY = 'aird.mail.import.';
const UPLOADS_KEY = 'aird.mail.uploads.';

export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    });
  });

// ── Pacing ──────────────────────────────────────────────────────────────────

export interface PaceLimits {
  readonly files: number;
  readonly bytes: number;
  readonly windowMs: number;
}

/** Stalwart's upload limit per account. */
export const UPLOAD_LIMITS: PaceLimits = { files: 1000, bytes: 50_000_000, windowMs: 3_600_000 };

/** Uploads made: when, and how many bytes. */
export type UploadLog = readonly (readonly [at: number, bytes: number])[];

/** The uploads still inside the limit's window, oldest first. */
export function recentUploads(log: UploadLog, now: number, limits: PaceLimits = UPLOAD_LIMITS): UploadLog {
  return log.filter(([at]) => at > now - limits.windowMs).toSorted((a, b) => a[0] - b[0]);
}

/**
 * How long to wait before uploading `size` more bytes so the window never holds
 * more than the limit (0: now). A file bigger than the whole limit goes at once:
 * the server says whether it takes it.
 */
export function waitBeforeUpload(log: UploadLog, size: number, now: number, limits: PaceLimits = UPLOAD_LIMITS): number {
  const recent = recentUploads(log, now, limits);
  let count = recent.length;
  let bytes = recent.reduce((total, [, used]) => total + used, 0);
  const fits = () => count + 1 <= limits.files && (bytes + size <= limits.bytes || size > limits.bytes);
  if (fits()) return 0;
  for (const [at, used] of recent) {
    count -= 1;
    bytes -= used;
    if (fits()) return Math.max(0, at + limits.windowMs - now);
  }
  return 0;
}

function readLog(account: string): UploadLog {
  const stored = readStored<unknown>(`${UPLOADS_KEY}${account}`);
  return Array.isArray(stored) ? stored.filter((entry): entry is [number, number] => Array.isArray(entry) && typeof entry[0] === 'number' && typeof entry[1] === 'number') : [];
}

function noteUpload(account: string, bytes: number): void {
  const now = Date.now();
  writeStored(`${UPLOADS_KEY}${account}`, [...recentUploads(readLog(account), now), [now, bytes]]);
}

/** Upload one message when the hourly limit allows it, waiting out a 429 too. */
async function uploadMessage(account: string, bytes: MailFileMessage['bytes'], signal: AbortSignal, onWait: (until: number) => void): Promise<string> {
  for (;;) {
    const wait = waitBeforeUpload(readLog(account), bytes.length, Date.now());
    if (wait > 0) {
      onWait(Date.now() + wait);
      await sleep(wait, signal);
      continue;
    }
    try {
      const { blobId } = await getEngine().upload(account, new Blob([bytes as BlobPart], { type: 'message/rfc822' }), { signal });
      noteUpload(account, bytes.length);
      return blobId;
    } catch (error) {
      if (!isEngineError(error) || error.code !== 'rate_limited') throw error;
      const until = Date.now() + Math.max(30_000, (error.retryAfter ?? 60) * 1000);
      onWait(until);
      await sleep(until - Date.now(), signal);
    }
  }
}

// ── Import ──────────────────────────────────────────────────────────────────

/** How far an import of a file got: messages before `done` were tried, and these ones failed. */
export interface ImportProgress {
  readonly done: number;
  readonly failed: readonly number[];
}

export interface Failure {
  readonly index: number;
  readonly name: string;
  readonly reason: string;
}

export interface ImportResult {
  readonly imported: number;
  readonly failed: readonly Failure[];
}

const fileKey = (file: File) => `${PROGRESS_KEY}${file.name}:${file.size}:${file.lastModified}`;

/** Progress as stored (older builds stored only the count done). */
export function parseProgress(stored: unknown): ImportProgress {
  if (typeof stored === 'number' && stored >= 0) return { done: stored, failed: [] };
  if (!stored || typeof stored !== 'object') return { done: 0, failed: [] };
  const { done, failed } = stored as { done?: unknown; failed?: unknown };
  return {
    done: typeof done === 'number' && done >= 0 ? done : 0,
    failed: Array.isArray(failed) ? failed.filter((index): index is number => Number.isInteger(index) && index >= 0) : [],
  };
}

/** How far an earlier import of this file got. Private windows can't remember: it starts over. */
export function readProgress(file: File): ImportProgress {
  return parseProgress(readStored<unknown>(fileKey(file)));
}

function writeProgress(file: File, progress: ImportProgress | null): void {
  if (!progress) removeStored(fileKey(file));
  else writeStored(fileKey(file), progress);
}

/** Messages an earlier import left to do: the ones that failed, then the rest. */
export function remaining(progress: ImportProgress, total: number): number {
  return progress.failed.filter((index) => index < total).length + Math.max(0, total - progress.done);
}

/**
 * Which creations of an Email/import the server turned down, with its reason.
 * A message it already has (alreadyExists) counts as imported.
 */
export function importFailures(result: Readonly<Record<string, unknown>> | undefined, names: ReadonlyMap<string, { index: number; name: string }>): Failure[] {
  const refused = (result?.notCreated ?? {}) as Readonly<Record<string, { type?: string; description?: string } | null>>;
  const out: Failure[] = [];
  for (const [creation, error] of Object.entries(refused)) {
    const message = names.get(creation);
    if (!message || error?.type === 'alreadyExists') continue;
    out.push({ ...message, reason: error?.description || error?.type || 'refused' });
  }
  return out;
}

/** A folder's path with "/" between the names, as .zip entries carry it ("Work/Projects"). */
export function folderPath(mailbox: Mailbox, byId: ReadonlyMap<string, Mailbox>): string {
  const parts = [mailboxName(mailbox)];
  const seen = new Set([mailbox.id]);
  for (let parent = mailbox.parentId ? byId.get(mailbox.parentId) : undefined; parent && !seen.has(parent.id); parent = parent.parentId ? byId.get(parent.parentId) : undefined) {
    seen.add(parent.id);
    parts.unshift(mailboxName(parent));
  }
  return parts.map((part) => part.replaceAll('/', '-')).join('/');
}

/** Folder for a .zip path ("Work/Projects"), made when missing; the chosen folder otherwise. */
async function folderFor(account: string, set: MailboxSet | undefined, path: string | undefined, fallback: string, made: Map<string, string>): Promise<string> {
  if (!path || !set) return fallback;
  const parts = path
    .replace(/^[^/]*\.zip:\s*/i, '')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  const clean = parts.join('/').toLowerCase();
  const existing = set.list.find((box) => folderPath(box, set.byId).toLowerCase() === clean);
  if (existing) return existing.id;
  const known = made.get(clean);
  if (known) return known;
  let parent: string | null = fallback === set.byRole.get('inbox')?.id ? null : fallback;
  for (const part of parts) {
    const under = set.list.find((box) => box.parentId === parent && (box.name ?? '').toLowerCase() === part.toLowerCase());
    if (under) {
      parent = under.id;
      continue;
    }
    const [result] = await getEngine().jmap([['Mailbox/set', { accountId: account, create: { box: { name: part, parentId: parent } } }]]);
    const id = (result?.created as Record<string, { id: string }> | undefined)?.box?.id;
    if (!id) return fallback;
    parent = id;
  }
  if (parent) made.set(clean, parent);
  return parent ?? fallback;
}

export interface ImportRun {
  readonly account: string;
  readonly set: MailboxSet | undefined;
  readonly file: File;
  readonly messages: readonly MailFileMessage[];
  readonly target: string;
  readonly keepFlags: boolean;
  readonly signal: AbortSignal;
  readonly onProgress: (progress: Progress) => void;
}

/** Stop rather than skip: offline, signed out, stopped, or a hiccup worth trying again later. */
const stopsImport = (error: unknown) => !isEngineError(error) || isTransient(error.code) || error.code === 'aborted' || error.code === 'auth_expired' || error.code === 'xsrf_stale';

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Batch {
  readonly emails: Record<string, Record<string, unknown>>;
  readonly names: Map<string, { index: number; name: string }>;
  readonly failed: Failure[];
}

/** Upload a batch's messages (and make their .zip folders), ready for one Email/import. */
async function prepareBatch(run: ImportRun, batch: readonly number[], shownFrom: number, shownTotal: number, made: Map<string, string>): Promise<Batch> {
  const out: Batch = { emails: {}, names: new Map(), failed: [] };
  for (const [step, index] of batch.entries()) {
    run.signal.throwIfAborted();
    const message = run.messages[index];
    if (!message) continue;
    const shown = { label: run.file.name, done: shownFrom + step, total: shownTotal };
    try {
      const blobId = await uploadMessage(run.account, message.bytes, run.signal, (until) => run.onProgress({ ...shown, waitingUntil: until }));
      const keywords = Object.fromEntries([IMPORTED, ...(run.keepFlags ? message.keywords : ['$seen'])].map((keyword) => [keyword, true]));
      const box = await folderFor(run.account, run.set, message.folder, run.target, made);
      out.emails[`m${index}`] = { blobId, mailboxIds: { [box]: true }, keywords };
      out.names.set(`m${index}`, { index, name: message.name });
    } catch (error) {
      if (stopsImport(error)) throw error;
      out.failed.push({ index, name: message.name, reason: reasonOf(error) });
    }
    run.onProgress({ ...shown, done: shownFrom + step + 1 });
  }
  return out;
}

/** Import a prepared batch; returns the messages the server turned down. */
async function importBatch(account: string, batch: Batch): Promise<Failure[]> {
  if (!batch.names.size) return batch.failed;
  const [result] = await getEngine().jmap([['Email/import', { accountId: account, emails: batch.emails }]]);
  return [...batch.failed, ...importFailures(result, batch.names)];
}

/**
 * Import a file's messages a batch at a time. It remembers how far it got and
 * which messages failed, so choosing the same file again retries those and
 * carries on from there.
 */
export async function importMessages(run: ImportRun): Promise<ImportResult> {
  const total = run.messages.length;
  const before = readProgress(run.file);
  const retry = new Set(before.failed.filter((index) => index < total));
  const queue = [...retry, ...Array.from({ length: Math.max(0, total - before.done) }, (_, index) => before.done + index)];
  const failed: Failure[] = [];
  const made = new Map<string, string>();
  const fresh = before.done === 0 && !before.failed.length;
  let done = before.done;
  let imported = 0;
  for (let at = 0; at < queue.length; at += IMPORT_BATCH) {
    const batch = queue.slice(at, at + IMPORT_BATCH);
    const batchFailed = await importBatch(run.account, await prepareBatch(run, batch, at, queue.length, made));
    // Not one message of a new import's first batch went in: something is wrong with all of them, so stop and say why.
    if (fresh && at === 0 && batch.length && batchFailed.length === batch.length) throw new Error(batchFailed[0]?.reason ?? 'refused');
    imported += batch.length - batchFailed.length;
    failed.push(...batchFailed);
    for (const index of batch) retry.delete(index);
    done = Math.max(done, ...batch.map((index) => index + 1));
    writeProgress(run.file, { done, failed: [...retry, ...failed.map((item) => item.index)] });
  }
  writeProgress(run.file, failed.length ? { done: total, failed: failed.map((item) => item.index) } : null);
  return { imported, failed };
}

// ── Export ──────────────────────────────────────────────────────────────────

/** What to export: one folder, all mail but Trash and Junk, or everything. */
export type ExportScope = { readonly kind: 'folder'; readonly folder: string } | { readonly kind: 'all' } | { readonly kind: 'everything' };

export type ExportKind = 'mbox' | 'zip' | 'csv';

/** Where the file goes as it is written. */
export interface ExportSink {
  write(part: Blob): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** Writes messages in a format (in the mail-io worker, or on the page). */
export interface ExportStream {
  add(message: ExportMessage): Promise<Blob>;
  finish(): Promise<Blob>;
}

export interface ExportRun {
  readonly account: string;
  readonly set: MailboxSet | undefined;
  readonly scope: ExportScope;
  readonly kind: ExportKind;
  readonly sink: ExportSink;
  /** For mbox and zip. */
  readonly stream: ExportStream | null;
  readonly signal: AbortSignal;
  readonly onProgress: (progress: Progress) => void;
  /** Messages per page (tests lower it). */
  readonly page?: number;
}

interface Listed {
  readonly id: string;
  readonly blobId?: string;
  readonly receivedAt?: string;
  readonly from?: readonly { name?: string | null; email: string }[] | null;
  readonly to?: readonly { name?: string | null; email: string }[] | null;
  readonly cc?: readonly { name?: string | null; email: string }[] | null;
  readonly subject?: string | null;
  readonly mailboxIds?: Readonly<Record<string, boolean>>;
  readonly keywords?: Readonly<Record<string, boolean>>;
  readonly size?: number;
  readonly hasAttachment?: boolean;
}

const EXPORT_PROPS = ['blobId', 'receivedAt', 'from', 'to', 'cc', 'subject', 'mailboxIds', 'keywords', 'size', 'hasAttachment'];

function filterFor(scope: ExportScope, set: MailboxSet | undefined): Record<string, unknown> | null {
  if (scope.kind === 'folder') return { inMailbox: scope.folder };
  if (scope.kind === 'everything') return null;
  const skip = ['trash', 'junk'].map((role) => set?.byRole.get(role)?.id).filter((id): id is string => !!id);
  return skip.length ? { inMailboxOtherThan: skip } : null;
}

const people = (list: Listed['to']) => (list ?? []).map((person) => (person.name ? `${person.name} <${person.email}>` : person.email)).join('; ');

const CSV_COLUMNS = ['date', 'fromName', 'fromAddress', 'to', 'cc', 'subject', 'folders', 'size', 'read', 'starred', 'tags', 'attachments'] as const;

/** The CSV columns, in order. */
export function csvHeader(): string {
  return csvLine(CSV_COLUMNS.map((column) => t(`mail.io.csv.${column}` as MessageKey)));
}

/** One message as a CSV line. */
export function csvRow(email: Listed, set: MailboxSet | undefined, tags: readonly MailTagDef[]): string {
  const keywords = Object.keys(email.keywords ?? {}).filter((keyword) => email.keywords?.[keyword]);
  const folders = Object.keys(email.mailboxIds ?? {}).map((id) => {
    const box = set?.byId.get(id);
    return box && set ? mailboxPath(box, set.byId) : id;
  });
  const tagNames = keywords.flatMap((keyword) => tags.find((tag) => tag.keyword === keyword)?.name ?? (keyword.startsWith('$') ? [] : [keyword]));
  const yes = (on: boolean) => (on ? t('mail.io.csv.yes') : t('mail.io.csv.no'));
  const sender = email.from?.[0];
  return csvLine([
    email.receivedAt ?? '',
    sender?.name ?? '',
    sender?.email ?? '',
    people(email.to),
    people(email.cc),
    email.subject ?? '',
    folders.join('; '),
    email.size ?? 0,
    yes(keywords.includes('$seen')),
    yes(keywords.includes('$flagged')),
    tagNames.join('; '),
    yes(!!email.hasAttachment),
  ]);
}

/** A file name inside a .zip: the folder path, then the subject. */
function entryName(email: Listed, set: MailboxSet | undefined): string {
  const box = set?.byId.get(Object.keys(email.mailboxIds ?? {})[0] ?? '');
  const dir = box && set ? `${folderPath(box, set.byId)}/` : '';
  const subject = (email.subject ?? '').replace(/[^\w .-]+/g, ' ').trim().slice(0, 60) || email.id;
  return `${dir}${subject}.eml`;
}

/** The suggested file name. */
export function exportName(scope: ExportScope, kind: ExportKind, set: MailboxSet | undefined): string {
  let base = 'all-mail';
  if (scope.kind === 'folder') base = mailboxName(set?.byId.get(scope.folder)) || 'mail';
  else if (scope.kind === 'everything') base = 'mailbox';
  return `${base.replace(/[\\/:*?"<>|]+/g, '-')}.${kind}`;
}

/** One page of the export: the ids found there, and those messages. */
async function exportPage(run: ExportRun, filter: Record<string, unknown> | null, position: number, page: number): Promise<{ ids: readonly string[]; list: readonly Listed[]; total: number | null }> {
  const [found, got] = await getEngine().jmap([
    ['Email/query', { accountId: run.account, filter, sort: [{ property: 'receivedAt', isAscending: true }], position, limit: page, calculateTotal: position === 0 }],
    ['Email/get', { accountId: run.account, '#ids': { resultOf: 0, path: '/ids' }, properties: EXPORT_PROPS }],
  ]);
  return {
    ids: (found?.ids as readonly string[] | undefined) ?? [],
    list: (got?.list as readonly Listed[] | undefined) ?? [],
    total: typeof found?.total === 'number' ? found.total : null,
  };
}

/** Write one message: a CSV line, or the message itself into the .mbox or .zip. */
async function exportOne(run: ExportRun, email: Listed, tags: readonly MailTagDef[]): Promise<void> {
  if (run.kind === 'csv' || !run.stream) {
    await run.sink.write(new Blob([csvRow(email, run.set, tags)], { type: 'text/csv' }));
    return;
  }
  const blob = await getEngine().download(run.account, email.blobId ?? '', 'message.eml', 'message/rfc822', { signal: run.signal });
  const message: ExportMessage = { name: entryName(email, run.set), bytes: new Uint8Array(await blob.arrayBuffer()), from: email.from?.[0]?.email ?? '', date: Date.parse(email.receivedAt ?? '') || Date.now() };
  await run.sink.write(await run.stream.add(message));
}

/**
 * Export mail a page at a time (oldest first, so mail arriving meanwhile only
 * adds to the end), writing each message to the sink as it comes. Returns how
 * many messages went in.
 */
export async function exportMail(run: ExportRun, tags: readonly MailTagDef[] = []): Promise<number> {
  const page = run.page ?? 200;
  const filter = filterFor(run.scope, run.set);
  const seen = new Set<string>();
  const label = t('mail.io.exporting');
  let total = 0;
  if (run.kind === 'csv') await run.sink.write(new Blob(['\ufeff', csvHeader()], { type: 'text/csv' }));
  for (let position = 0; ; position += page) {
    run.signal.throwIfAborted();
    const found = await exportPage(run, filter, position, page);
    total = found.total ?? total;
    for (const email of found.list) {
      if (seen.has(email.id)) continue;
      run.signal.throwIfAborted();
      seen.add(email.id);
      await exportOne(run, email, tags);
      run.onProgress({ label, done: seen.size, total: Math.max(total, seen.size) });
    }
    if (found.ids.length < page) break;
  }
  if (run.stream && run.kind !== 'csv') await run.sink.write(await run.stream.finish());
  await run.sink.close();
  return seen.size;
}
