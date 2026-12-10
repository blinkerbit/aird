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

export async function markFolderRead(account: string, folder: string, label: string): Promise<Done> {
  const ids = await allIds(account, { operator: 'AND', conditions: [{ inMailbox: folder }, { notKeyword: KEYWORD.seen }] });
  return applyUpdates(account, new Map(ids.map((id) => [id, { [`keywords/${KEYWORD.seen}`]: true }])), label);
}

/** Delete everything in a folder for good (Trash, Junk). Can't be undone once sent. */
export async function emptyFolder(account: string, folder: string, label: string): Promise<Done> {
  const ids = await allIds(account, { inMailbox: folder });
  return destroyEmails(account, ids, label);
}
