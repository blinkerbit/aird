// Changing mail: keywords (read, star, pin, tags), moving between folders,
// junk, delete. Every change goes through the engine, so it shows at once,
// survives going offline, and can be undone. Conversations act on their
// messages: moving a conversation out of a folder moves only its messages in
// that folder (the copy in Sent stays in Sent).
import { getEngine } from '@engine';
import type { ChangeHandle, ChangeOutcome } from '@engine';
import { loadConversations, loadRecords } from './load';
import { MEMBER_PROPS } from './props';
import type { Email, Mailbox } from './types';
import { KEYWORD, has, whereOf } from './types';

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

/** Delete for good, held a moment so Undo can still cancel it. */
export function destroyEmails(account: string, ids: readonly string[], label: string, holdMs = 8000): Done {
  const engine = getEngine();
  const handles = chunks(ids).map((part) => engine.change({ ...whereOf(account, 'Email'), destroy: part, label, holdMs }));
  return finish(handles, ids.length);
}

function finish(handles: readonly ChangeHandle[], count: number): Done {
  return {
    handles,
    count,
    undo: async () => {
      // Newest first, so a later part never lands on top of an earlier undo.
      for (const handle of [...handles].reverse()) await handle.undo();
    },
    done: Promise.all(handles.map((handle) => handle.done)),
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
}

/** Folders a message leaves when moved "out of everything" (search results). */
const KEEP_ROLES = new Set(['sent', 'drafts']);

/** A move takes a message out of the folder being looked at; from search results, out of every folder but Sent and Drafts. */
function leavesFolder(box: string, scope: Scope, byId: ReadonlyMap<string, Mailbox>): boolean {
  if (scope.folder) return box === scope.folder;
  return !KEEP_ROLES.has(byId.get(box)?.role ?? '');
}

/** The folder part of a move: into the target, and out of the folders it leaves (none for a copy). */
function movePatch(email: Email, target: string, leaves: (box: string) => boolean, copy: boolean): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (!has(email.mailboxIds, target)) patch[`mailboxIds/${target}`] = true;
  if (copy) return patch;
  for (const box of Object.keys(email.mailboxIds ?? {})) {
    if (box !== target && has(email.mailboxIds, box) && leaves(box)) patch[`mailboxIds/${box}`] = null;
  }
  return patch;
}

/** Move (or copy) to a folder. From a folder, only the messages in it move. */
export async function moveTo(scope: Scope, target: string, label: string, byId: ReadonlyMap<string, Mailbox>, options: MoveOptions = {}): Promise<Done> {
  const emails = await messagesFor(scope, scope.folder ? 'folder' : 'all');
  const leaves = (box: string) => leavesFolder(box, scope, byId);
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    const patch = { ...movePatch(email, target, leaves, !!options.copy), ...keywordPatch(email, options.keywords ?? {}) };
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

/** Junk: move to the junk folder and train the filter; not junk does the reverse. */
export async function markJunk(scope: Scope, junk: boolean, byRole: ReadonlyMap<string, Mailbox>, byId: ReadonlyMap<string, Mailbox>, label: string): Promise<Done | null> {
  const target = byRole.get(junk ? 'junk' : 'inbox');
  if (!target) return null;
  return moveTo(scope, target.id, label, byId, { keywords: { [KEYWORD.junk]: junk, [KEYWORD.notJunk]: !junk } });
}
