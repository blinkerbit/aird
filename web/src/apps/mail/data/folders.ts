// Folder work: create, rename, move, delete (its mail goes to Trash first,
// since the gateway never lets a folder take its mail with it), mark all read,
// and empty Trash or Junk. Every change goes through the engine, so it works
// offline and can be undone.
import { getEngine } from '@engine';
import type { ChangeHandle } from '@engine';
import { applyUpdates, destroyEmails, type Done } from './mutate';
import type { Mailbox } from './types';
import { KEYWORD, whereOf } from './types';
import type { JmapFilter } from '../query/jmap';

const PAGE = 500;
/** Folder-wide work stops here (25,000 messages) rather than run for minutes. */
const MAX_PAGES = 50;

/** Every message id matching a filter, a page at a time. */
export async function allIds(account: string, filter: JmapFilter): Promise<string[]> {
  const engine = getEngine();
  const ids: string[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const [result] = await engine.jmap([['Email/query', { accountId: account, filter, position: page * PAGE, limit: PAGE, calculateTotal: page === 0 }]]);
    const found = (result?.ids as readonly string[] | undefined) ?? [];
    ids.push(...found);
    if (found.length < PAGE) break;
  }
  return ids;
}

function one(handle: ChangeHandle, count = 1): Done {
  return { handles: [handle], count, undo: () => handle.undo(), done: handle.done.then((outcome) => [outcome]) };
}

export function createFolder(account: string, name: string, parentId: string | null, label: string): Done {
  const handle = getEngine().change({ ...whereOf(account, 'Mailbox'), create: { folder: { name, parentId, isSubscribed: true } }, label });
  return one(handle);
}

export function renameFolder(account: string, id: string, name: string, label: string): Done {
  return one(getEngine().change({ ...whereOf(account, 'Mailbox'), update: { [id]: { name } }, label }));
}

export function moveFolder(account: string, id: string, parentId: string | null, label: string): Done {
  return one(getEngine().change({ ...whereOf(account, 'Mailbox'), update: { [id]: { parentId } }, label }));
}

export function setFolderSubscribed(account: string, id: string, isSubscribed: boolean, label: string): Done {
  return one(getEngine().change({ ...whereOf(account, 'Mailbox'), update: { [id]: { isSubscribed } }, label }));
}

/**
 * Delete a folder and its subfolders. Their mail moves to Trash first (in
 * Trash itself, mail is deleted for good), then the folders go, deepest first.
 */
export async function deleteFolder(account: string, folder: Mailbox, list: readonly Mailbox[], trash: Mailbox | undefined, label: string): Promise<Done> {
  const tree = [folder.id, ...descendantsOf(folder.id, list)];
  const handles: ChangeHandle[] = [];
  let count = 0;
  for (const id of tree) {
    const ids = await allIds(account, { inMailbox: id });
    count += ids.length;
    if (!ids.length) continue;
    if (trash && trash.id !== id) {
      const update = new Map(ids.map((emailId) => [emailId, { [`mailboxIds/${id}`]: null, [`mailboxIds/${trash.id}`]: true }]));
      handles.push(...applyUpdates(account, update, label).handles);
    } else handles.push(...destroyEmails(account, ids, label, 0).handles);
  }
  const deepestFirst = [...tree].reverse();
  handles.push(getEngine().change({ ...whereOf(account, 'Mailbox'), destroy: deepestFirst, label }));
  return {
    handles,
    count,
    undo: async () => {
      for (const handle of [...handles].reverse()) await handle.undo();
    },
    done: Promise.all(handles.map((handle) => handle.done)),
  };
}

function descendantsOf(id: string, list: readonly Mailbox[]): string[] {
  const out: string[] = [];
  const walk = (parent: string) => {
    for (const mailbox of list) {
      if (mailbox.parentId !== parent) continue;
      out.push(mailbox.id);
      walk(mailbox.id);
    }
  };
  walk(id);
  return out;
}

/** Mark everything in a folder read; with several ids, in each of them (a folder and its subfolders). */
export async function markFolderRead(account: string, folder: string | readonly string[], label: string): Promise<Done> {
  const ids = typeof folder === 'string' ? [folder] : folder;
  const where: JmapFilter = ids.length === 1 ? { inMailbox: ids[0] } : { operator: 'OR', conditions: ids.map((id) => ({ inMailbox: id })) };
  const unread = await allIds(account, { operator: 'AND', conditions: [where, { notKeyword: KEYWORD.seen }] });
  return applyUpdates(account, new Map(unread.map((id) => [id, { [`keywords/${KEYWORD.seen}`]: true }])), label);
}

/** Folders may nest this deep when the server doesn't say (RFC 8621 maxMailboxDepth). */
export const DEFAULT_MAX_DEPTH = 10;

/** How deep a folder sits: 1 for a top-level one. */
export function folderDepth(id: string | null, byId: ReadonlyMap<string, Mailbox>): number {
  let depth = 0;
  const seen = new Set<string>();
  for (let at = id ? byId.get(id) : undefined; at && !seen.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) {
    seen.add(at.id);
    depth += 1;
  }
  return depth;
}

/** Levels in a folder's subtree, itself included (1 without subfolders). */
export function subtreeHeight(id: string, list: readonly Mailbox[]): number {
  const below = list.filter((mailbox) => mailbox.parentId === id);
  return 1 + Math.max(0, ...below.map((mailbox) => subtreeHeight(mailbox.id, list)));
}

/** Why a folder can't go under a parent (null: top level): it would sit in itself, or too deep. Null when it can. */
export function moveProblem(folder: Mailbox, parentId: string | null, list: readonly Mailbox[], maxDepth: number | null | undefined): 'itself' | 'tooDeep' | null {
  if (parentId && (parentId === folder.id || descendantsOf(folder.id, list).includes(parentId))) return 'itself';
  const byId = new Map(list.map((mailbox) => [mailbox.id, mailbox]));
  const depth = folderDepth(parentId, byId) + subtreeHeight(folder.id, list);
  return depth > (maxDepth ?? DEFAULT_MAX_DEPTH) ? 'tooDeep' : null;
}

/**
 * Put a folder among its new siblings at `index` (and under `parentId`): its
 * siblings are numbered again (10, 20, …) when their sortOrders tie or leave
 * no room, so the order shows the same everywhere.
 */
export function placeFolder(account: string, folder: Mailbox, parentId: string | null, index: number, list: readonly Mailbox[], label: string): Done {
  const siblings = list
    .filter((mailbox) => (mailbox.parentId ?? null) === parentId && mailbox.id !== folder.id && !mailbox.role)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.name ?? '').localeCompare(b.name ?? ''));
  const order = [...siblings];
  order.splice(Math.max(0, Math.min(index, order.length)), 0, folder);
  const update: Record<string, Record<string, unknown>> = {};
  order.forEach((mailbox, at) => {
    const sortOrder = (at + 1) * 10;
    const patch: Record<string, unknown> = {};
    if (mailbox.sortOrder !== sortOrder) patch.sortOrder = sortOrder;
    if (mailbox.id === folder.id && (folder.parentId ?? null) !== parentId) patch.parentId = parentId;
    if (Object.keys(patch).length) update[mailbox.id] = patch;
  });
  if (!Object.keys(update).length) return { handles: [], count: 0, undo: () => Promise.resolve(), done: Promise.resolve([]) };
  return one(getEngine().change({ ...whereOf(account, 'Mailbox'), update, label }));
}

/** Rights a folder can be shared with: MailboxRights (RFC 8621), plus mayShare (RFC 9670). */
export const SHARE_RIGHTS = ['mayReadItems', 'maySetSeen', 'maySetKeywords', 'mayAddItems', 'mayRemoveItems', 'mayCreateChild', 'mayRename', 'mayDelete', 'mayShare'] as const;
export type ShareRight = (typeof SHARE_RIGHTS)[number];
export type ShareRights = Readonly<Partial<Record<string, boolean>>>;

/** The usual sets of rights; anything else is "custom". */
export const SHARE_PRESETS = {
  read: ['mayReadItems', 'maySetSeen'],
  write: ['mayReadItems', 'maySetSeen', 'maySetKeywords', 'mayAddItems', 'mayRemoveItems'],
  manage: [...SHARE_RIGHTS],
} as const satisfies Readonly<Record<string, readonly ShareRight[]>>;
export type SharePreset = keyof typeof SHARE_PRESETS | 'custom';

export function rightsOf(preset: Exclude<SharePreset, 'custom'>): Record<ShareRight, boolean> {
  const on = new Set<ShareRight>(SHARE_PRESETS[preset]);
  return Object.fromEntries(SHARE_RIGHTS.map((right) => [right, on.has(right)])) as Record<ShareRight, boolean>;
}

/** Which preset a set of rights is, or 'custom'. */
export function presetOf(rights: ShareRights): SharePreset {
  const on = SHARE_RIGHTS.filter((right) => rights[right] === true);
  for (const preset of ['read', 'write', 'manage'] as const) {
    const want: readonly ShareRight[] = SHARE_PRESETS[preset];
    if (on.length === want.length && want.every((right) => on.includes(right))) return preset;
  }
  return 'custom';
}

/** Who a folder is shared with now, by principal id. */
export async function loadSharing(account: string, id: string): Promise<Readonly<Record<string, ShareRights>>> {
  const [result] = await getEngine().jmap([['Mailbox/get', { accountId: account, ids: [id], properties: ['shareWith'] }]]);
  const [box] = (result?.list as readonly Mailbox[] | undefined) ?? [];
  return box?.shareWith ?? {};
}

export interface Principal {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly type: string | null;
}

/**
 * People and groups by principal id (JMAP Principals): the ids asked for, or
 * with none, every one the server lets this person see.
 */
export async function loadPrincipals(account: string, ids: readonly string[] | null): Promise<Principal[]> {
  if (ids && !ids.length) return [];
  const engine = getEngine();
  const session = await engine.jmapSession();
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:principals'] ?? account;
  const [result] = await engine.jmap([['Principal/get', { accountId, ids, properties: ['id', 'name', 'email', 'type'] }]]);
  const list = (result?.list as readonly { id?: unknown; name?: unknown; email?: unknown; type?: unknown }[] | undefined) ?? [];
  return list.flatMap((item) => {
    if (typeof item.id !== 'string') return [];
    const email = typeof item.email === 'string' && item.email ? item.email : null;
    const name = typeof item.name === 'string' && item.name ? item.name : (email ?? item.id);
    return [{ id: item.id, name, email, type: typeof item.type === 'string' ? item.type : null }];
  });
}

/** Share a folder with people (rights by principal id; null takes one off). */
export function setSharing(account: string, id: string, changes: Readonly<Record<string, ShareRights | null>>, label: string): Done {
  const update = Object.fromEntries(Object.entries(changes).map(([principal, rights]) => [`shareWith/${principal}`, rights]));
  return one(getEngine().change({ ...whereOf(account, 'Mailbox'), update: { [id]: update }, label }));
}

/** Delete everything in a folder for good (Trash, Junk). Can't be undone once sent. */
export async function emptyFolder(account: string, folder: string, label: string): Promise<Done> {
  const ids = await allIds(account, { inMailbox: folder });
  return destroyEmails(account, ids, label);
}
