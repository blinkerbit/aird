// Changing mail: keywords (read, star, pin, tags), moving between folders,
// junk, delete, restore. Every change goes through the engine, so it shows at
// once, survives going offline, and can be undone. Conversations act on their
// messages: moving a conversation out of a folder moves only its messages in
// that folder (the copy in Sent stays in Sent).
import { getEngine } from '@engine';
import type { ChangeHandle, ChangeOutcome } from '@engine';
import { loadConversations, loadRecords } from './load';
import { MEMBER_PROPS } from './props';
import type { Email, Flags, Mailbox } from './types';
import { KEYWORD, ORIGIN_PREFIX, has, whereOf } from './types';

/** Most messages one change sends (the gateway's maxObjectsInSet). */
export const SET_CHUNK = 500;

export interface Scope {
  readonly account: string;
  /** Messages as listed (one per conversation when conversations are on). */
  readonly ids: readonly string[];
  readonly conversations: boolean;
  /** The folder being looked at, or null (search results, combined views). */
  readonly folder: string | null;
}

export type Pick = 'all' | 'folder' | 'latest';

export interface Done {
  readonly handles: readonly ChangeHandle[];
  /** How many messages changed. */
  readonly count: number;
  readonly undo: () => Promise<void>;
  /** Settles when the server took every part. */
  readonly done: Promise<readonly ChangeOutcome[]>;
  /** When set (ms since 1970): after this, Undo can no longer bring it back (a deletion for good, once sent). */
  readonly until?: number;
}

const latestFirst = (a: Email, b: Email) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? '');

/** The messages a change applies to. */
export async function messagesFor(scope: Scope, pick: Pick, skip: ReadonlySet<string> = new Set()): Promise<Email[]> {
  const rows = await loadRecords<Email>(whereOf(scope.account, 'Email'), scope.ids, MEMBER_PROPS);
  const listed = scope.ids.map((id) => rows.get(id)).filter((email): email is Email => !!email);
  if (!scope.conversations) return listed;
  const conversations = await loadConversations(scope.account, listed);
  const out: Email[] = [];
  for (const conversation of conversations) {
    const own = conversation.emails.filter((email) => !Object.keys(email.mailboxIds ?? {}).some((box) => skip.has(box)) || conversation.emails.length === 1);
    if (pick === 'latest') {
      const latest = [...own].sort(latestFirst)[0];
      if (latest) out.push(latest);
    } else if (pick === 'folder' && scope.folder) {
      out.push(...own.filter((email) => has(email.mailboxIds, scope.folder ?? '')));
    } else {
      out.push(...own);
    }
  }
  return dedupe(out);
}

function dedupe(list: readonly Email[]): Email[] {
  const seen = new Set<string>();
  return list.filter((email) => !seen.has(email.id) && seen.add(email.id));
}

function chunks<T>(list: readonly T[], size = SET_CHUNK): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < list.length; at += size) out.push(list.slice(at, at + size));
  return out;
}

/** Send updates in parts the server accepts, as one undoable change. */
export function applyUpdates(account: string, update: ReadonlyMap<string, Readonly<Record<string, unknown>>>, label: string, holdMs?: number): Done {
  const engine = getEngine();
  const entries = [...update.entries()];
  const handles = chunks(entries).map((part) =>
    engine.change({ ...whereOf(account, 'Email'), update: Object.fromEntries(part), label, ...(holdMs ? { holdMs } : {}) }),
  );
  return finish(handles, entries.length);
}

/** Delete for good, held a moment so Undo can still cancel it; once sent, it can't be undone. */
export function destroyEmails(account: string, ids: readonly string[], label: string, holdMs = 8000): Done {
  const engine = getEngine();
  const handles = chunks(ids).map((part) => engine.change({ ...whereOf(account, 'Email'), destroy: part, label, holdMs }));
  return finish(handles, ids.length, Date.now() + holdMs);
}

function finish(handles: readonly ChangeHandle[], count: number, until?: number): Done {
  return {
    handles,
    count,
    undo: async () => {
      // Newest first, so a later part never lands on top of an earlier undo.
      for (const handle of [...handles].reverse()) await handle.undo();
    },
    done: Promise.all(handles.map((handle) => handle.done)),
    ...(until === undefined ? {} : { until }),
  };
}

/** Set or clear one keyword (read, star, pin, a tag). */
export async function setKeyword(scope: Scope, keyword: string, on: boolean, label: string, pick: Pick = 'all'): Promise<Done> {
  const emails = await messagesFor(scope, on && keyword === KEYWORD.flagged ? 'latest' : pick);
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    if (has(email.keywords, keyword) === on) continue;
    update.set(email.id, { [`keywords/${keyword}`]: on ? true : null });
  }
  return applyUpdates(scope.account, update, label);
}

/** Keywords turned on or off on one message, leaving out those that are so already. */
function keywordPatch(email: Email, changes: Readonly<Record<string, boolean>>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [keyword, on] of Object.entries(changes)) {
    if (has(email.keywords, keyword) !== on) patch[`keywords/${keyword}`] = on ? true : null;
  }
  return patch;
}

/** Several keywords at once, each on or off (the three-state tag picker). */
export async function setKeywords(scope: Scope, changes: Readonly<Record<string, boolean>>, label: string): Promise<Done> {
  const emails = await messagesFor(scope, 'all');
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    const patch = keywordPatch(email, changes);
    if (Object.keys(patch).length) update.set(email.id, patch);
  }
  return applyUpdates(scope.account, update, label);
}

export interface MoveOptions {
  /** Also set these keywords ($junk on Report spam). */
  readonly keywords?: Readonly<Record<string, boolean>>;
  /** Copy instead of move (keep the folder it's in). */
  readonly copy?: boolean;
  /** Note the folders each message leaves, so Restore can put it back (moving to Trash). */
  readonly remember?: boolean;
}

/** Folders a message leaves when moved "out of everything" (search results). */
const KEEP_ROLES = new Set(['sent', 'drafts']);

/** A move takes a message out of the folder being looked at; from search results, out of every folder but Sent and Drafts. */
function leavesFolder(box: string, scope: Scope, byId: ReadonlyMap<string, Mailbox>): boolean {
  if (scope.folder) return box === scope.folder;
  return !KEEP_ROLES.has(byId.get(box)?.role ?? '');
}

/** A mailbox id that can be part of a keyword (RFC 8621 keywords take no spaces or ( ) { ] % * " \). */
const KEYWORD_SAFE = /^[^\s(){\]%*"\\]{1,200}$/;

/** The folders Restore puts a message back in, from the notes a move to Trash left on it. */
export function originsOf(email: Email): string[] {
  return Object.keys(email.keywords ?? {})
    .filter((keyword) => has(email.keywords, keyword) && keyword.startsWith(ORIGIN_PREFIX))
    .map((keyword) => keyword.slice(ORIGIN_PREFIX.length));
}

/** Notes that only mean something where the message is now: Restore's origins and "back from snooze". */
function clearNotes(email: Email, patch: Record<string, unknown>): void {
  for (const keyword of Object.keys(email.keywords ?? {})) {
    if (keyword.startsWith(ORIGIN_PREFIX) || keyword === KEYWORD.wasSnoozed) patch[`keywords/${keyword}`] = null;
  }
}

/** The folder part of a move: into the target, and out of the folders it leaves (none for a copy). */
function movePatch(email: Email, target: string, leaves: (box: string) => boolean, options: MoveOptions): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (!has(email.mailboxIds, target)) patch[`mailboxIds/${target}`] = true;
  if (options.copy) return patch;
  const left: string[] = [];
  for (const box of Object.keys(email.mailboxIds ?? {})) {
    if (box === target || !has(email.mailboxIds, box) || !leaves(box)) continue;
    patch[`mailboxIds/${box}`] = null;
    left.push(box);
  }
  if (!Object.keys(patch).length) return patch;
  clearNotes(email, patch);
  if (options.remember) {
    for (const box of left) if (KEYWORD_SAFE.test(box)) patch[`keywords/${ORIGIN_PREFIX}${box}`] = true;
  }
  return patch;
}

/** Move (or copy) to a folder. From a folder, only the messages in it move. */
export async function moveTo(scope: Scope, target: string, label: string, byId: ReadonlyMap<string, Mailbox>, options: MoveOptions = {}): Promise<Done> {
  const emails = await messagesFor(scope, scope.folder ? 'folder' : 'all');
  const leaves = (box: string) => leavesFolder(box, scope, byId);
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    const patch = { ...movePatch(email, target, leaves, options), ...keywordPatch(email, options.keywords ?? {}) };
    if (Object.keys(patch).length) update.set(email.id, patch);
  }
  return applyUpdates(scope.account, update, label);
}

/** Restore's patch: back to the folders it left for Trash that still exist (else the fallback, the Inbox), out of Trash. */
export function restorePatch(email: Email, trash: string, fallback: string, exists: (id: string) => boolean): Record<string, unknown> {
  const origins = originsOf(email).filter((id) => id !== trash && exists(id));
  const patch: Record<string, unknown> = {};
  for (const id of origins.length ? origins : [fallback]) if (!has(email.mailboxIds, id)) patch[`mailboxIds/${id}`] = true;
  if (has(email.mailboxIds, trash)) patch[`mailboxIds/${trash}`] = null;
  for (const keyword of Object.keys(email.keywords ?? {})) if (keyword.startsWith(ORIGIN_PREFIX)) patch[`keywords/${keyword}`] = null;
  return patch;
}

/** Put mail in Trash back where it was before it was deleted. */
export async function restoreFromTrash(scope: Scope, trash: string, fallback: string, byId: ReadonlyMap<string, Mailbox>, label: string): Promise<Done> {
  const emails = (await messagesFor({ ...scope, folder: trash }, 'folder')).filter((email) => has(email.mailboxIds, trash));
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    const patch = restorePatch(email, trash, fallback, (id) => byId.has(id));
    if (Object.keys(patch).length) update.set(email.id, patch);
  }
  return applyUpdates(scope.account, update, label);
}

/** Take messages out of the folder being looked at, without putting them anywhere else (Gmail's "remove label"). */
export async function removeFromFolder(scope: Scope, label: string): Promise<Done> {
  const folder = scope.folder;
  if (!folder) return applyUpdates(scope.account, new Map(), label);
  const emails = await messagesFor(scope, 'folder');
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    const boxes = Object.keys(email.mailboxIds ?? {}).filter((box) => has(email.mailboxIds, box));
    // A message must stay in at least one folder.
    if (boxes.length > 1) update.set(email.id, { [`mailboxIds/${folder}`]: null });
  }
  return applyUpdates(scope.account, update, label);
}

/** Delete for good: every message of the listed conversations (or the listed messages). */
export async function deleteForever(scope: Scope, label: string): Promise<Done> {
  const emails = await messagesFor(scope, scope.folder ? 'folder' : 'all');
  return destroyEmails(
    scope.account,
    emails.map((email) => email.id),
    label,
  );
}

/** Junk: move to the junk folder and train the filter; not junk does the reverse. Phishing also says so. */
export async function markJunk(scope: Scope, junk: boolean, byRole: ReadonlyMap<string, Mailbox>, byId: ReadonlyMap<string, Mailbox>, label: string, phishing = false): Promise<Done | null> {
  const target = byRole.get(junk ? 'junk' : 'inbox');
  if (!target) return null;
  const keywords: Record<string, boolean> = { [KEYWORD.junk]: junk, [KEYWORD.notJunk]: !junk, ...(phishing ? { [KEYWORD.phishing]: true } : {}) };
  return moveTo(scope, target.id, label, byId, { keywords });
}

// -- Other mailboxes (shared mailboxes, other accounts) ------------------------------

/** Most messages one Email/copy carries. */
const COPY_CHUNK = 200;

interface Copied {
  readonly from: string;
  readonly to: string;
  readonly mailboxIds: Flags;
  readonly keywords: Flags;
}

type Jmap = ReturnType<typeof getEngine>['jmap'];

/** Keywords to carry over: tags and state, but not notes about folders of the other account. */
function carried(keywords: Flags | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [keyword, on] of Object.entries(keywords ?? {})) if (on && !keyword.startsWith(ORIGIN_PREFIX)) out[keyword] = true;
  return out;
}

/** One Email/copy per chunk; returns what was made, source id to new id. */
async function copyAcross(jmap: Jmap, from: string, to: string, items: readonly { id: string; mailboxIds: Flags; keywords: Flags }[], destroy: boolean): Promise<Map<string, string>> {
  const made = new Map<string, string>();
  for (const part of chunks(items, COPY_CHUNK)) {
    const create = Object.fromEntries(part.map((item, index) => [`c${index}`, { id: item.id, mailboxIds: item.mailboxIds, keywords: item.keywords }]));
    const [answer] = await jmap([['Email/copy', { fromAccountId: from, accountId: to, create, onSuccessDestroyOriginal: destroy }]]);
    const created = (answer?.created ?? {}) as Readonly<Record<string, { readonly id?: string } | undefined>>;
    part.forEach((item, index) => {
      const id = created[`c${index}`]?.id;
      if (id) made.set(item.id, id);
    });
  }
  return made;
}

/**
 * Move or copy mail into a folder of another account the person can reach (a
 * shared mailbox). Email/copy makes the new messages; a move then removes the
 * originals. Undo takes the copies back (or moves the mail home again).
 */
export async function transferTo(scope: Scope, toAccount: string, target: string, move: boolean, label: string): Promise<Done> {
  const emails = await messagesFor(scope, scope.folder ? 'folder' : 'all');
  const engine = getEngine();
  const jmap: Jmap = (calls) => engine.jmap(calls);
  const items = emails.map((email) => ({ id: email.id, mailboxIds: { [target]: true }, keywords: carried(email.keywords) }));
  const made = await copyAcross(jmap, scope.account, toAccount, items, move);
  const copied: Copied[] = emails.flatMap((email) => {
    const to = made.get(email.id);
    return to ? [{ from: email.id, to, mailboxIds: email.mailboxIds ?? {}, keywords: email.keywords ?? {} }] : [];
  });
  const undo = async (): Promise<void> => {
    if (!copied.length) return;
    if (!move) {
      await engine.change({ ...whereOf(toAccount, 'Email'), destroy: copied.map((item) => item.to), label }).done;
      return;
    }
    const back = copied.map((item) => ({ id: item.to, mailboxIds: item.mailboxIds, keywords: carried(item.keywords) }));
    await copyAcross(jmap, toAccount, scope.account, back, true);
  };
  return { handles: [], count: copied.length, undo, done: Promise.resolve([]) };
}
