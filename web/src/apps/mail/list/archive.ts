// Reorganising the archive after its scheme changes: mail already archived
// moves into one Archive folder, or into Archive/2026, or Archive/2026/12, by
// the date it arrived. Folders it needs are made; folders left empty stay (a
// person may have put them there). One undoable change per account.
import { getEngine } from '@engine';
import { t } from '@shell';
import { allIds } from '../data/folders';
import { loadRecords } from '../data/load';
import type { MailboxSet } from '../data/mailboxes';
import { applyUpdates, type Done } from '../data/mutate';
import { has, whereOf, type Email, type Mailbox } from '../data/types';
import type { ArchiveMode } from '../settings/defs';

/** Messages one reorganising run moves at most (per account). */
export const MAX_REORGANISE = 20_000;

/** The folders under a folder, at any depth. */
export function subfolders(root: string, list: readonly Mailbox[]): string[] {
  const out: string[] = [];
  const walk = (parent: string) => {
    for (const box of list) {
      if (box.parentId !== parent) continue;
      out.push(box.id);
      walk(box.id);
    }
  };
  walk(root);
  return out;
}

/** Where a message belongs under the archive: "" (the archive itself), "2026", or "2026/12". */
export function archivePath(receivedAt: string | undefined, mode: ArchiveMode): string {
  if (mode === 'single') return '';
  const date = new Date(receivedAt ?? Date.now());
  const year = String(date.getFullYear());
  return mode === 'year' ? year : `${year}/${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/** Finds (or makes) the folders of a path under the archive, remembering what it made. */
function folderMaker(set: MailboxSet, root: string) {
  const made = new Map<string, string>();
  const find = (parent: string, name: string): string | undefined =>
    made.get(`${parent}/${name}`) ?? set.list.find((box) => box.parentId === parent && (box.name ?? '').toLowerCase() === name.toLowerCase())?.id;
  const child = async (parent: string, name: string): Promise<string> => {
    const known = find(parent, name);
    if (known) return known;
    const handle = getEngine().change({ ...whereOf(set.account, 'Mailbox'), create: { folder: { name, parentId: parent, isSubscribed: true } }, label: t('mail.folder.creating', { name }) });
    const id = (await handle.done).created.folder;
    if (!id) throw new Error(t('mail.folder.createFailed', { name }));
    made.set(`${parent}/${name}`, id);
    return id;
  };
  return async (path: string): Promise<string> => {
    let at = root;
    for (const part of path.split('/').filter(Boolean)) at = await child(at, part);
    return at;
  };
}

/** The moves that put one message where the scheme says (null when it is there already). */
export function reorganisePatch(email: Email, target: string, tree: ReadonlySet<string>): Record<string, unknown> | null {
  const boxes = Object.keys(email.mailboxIds ?? {}).filter((box) => has(email.mailboxIds, box) && tree.has(box));
  if (boxes.length === 1 && boxes[0] === target) return null;
  const patch: Record<string, unknown> = {};
  for (const box of boxes) if (box !== target) patch[`mailboxIds/${box}`] = null;
  if (!has(email.mailboxIds, target)) patch[`mailboxIds/${target}`] = true;
  return Object.keys(patch).length ? patch : null;
}

/** Reorganise one account's archive into `mode`; resolves with the undoable change (null without an archive). */
export async function reorganiseArchive(set: MailboxSet, mode: ArchiveMode, onProgress?: (done: number, total: number) => void): Promise<Done | null> {
  const archive = set.byRole.get('archive');
  if (!archive) return null;
  const folders = [archive.id, ...subfolders(archive.id, set.list)];
  const tree = new Set(folders);
  const ids = new Set<string>();
  for (const folder of folders) {
    for (const id of await allIds(set.account, { inMailbox: folder })) {
      if (ids.size >= MAX_REORGANISE) break;
      ids.add(id);
    }
  }
  const list = [...ids];
  const target = folderMaker(set, archive.id);
  const update = new Map<string, Record<string, unknown>>();
  const PART = 500;
  for (let at = 0; at < list.length; at += PART) {
    const records = await loadRecords<Email>(whereOf(set.account, 'Email'), list.slice(at, at + PART), ['id', 'mailboxIds', 'receivedAt']);
    for (const email of records.values()) {
      const patch = reorganisePatch(email, await target(archivePath(email.receivedAt, mode)), tree);
      if (patch) update.set(email.id, patch);
    }
    onProgress?.(Math.min(at + PART, list.length), list.length);
  }
  return applyUpdates(set.account, update, t('mail.archiving.label'));
}
