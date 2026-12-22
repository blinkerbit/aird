// Files' actions: on the selection bar, in row and "more" menus, as keyboard
// shortcuts and in the command bar. They act on the selected paths (refs of
// kind 'files.path') or, with nothing selected, on the folder shown.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { getAction, runActionById } from '@actions';
import { chooseFiles } from '@kit/drop';
import { toast } from '@kit/toast';
import { parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { writeRaw } from '@lib/storage';
import { navigate, pickFolder, useMe } from '@shell';
import { askChoice, askNewFolder, askRename, editTags, showInfo } from './dialogs';
import { favoriteSet, toggleFavorite } from './data/favorites';
import { invalidate, loadFolder } from './data/folders';
import { isEditable } from './data/kinds';
import { copyEntriesToOneDrive } from './data/onedrive';
import { deleteLater, folderLabel, planTransfer, resolveClashes, runTransfer, type ConflictChoice, type Transfer } from './data/ops';
import { inFiles, place } from './data/place';
import { allowed, changeable, editUrl, entryUrl, fileUrl, folderUrl, isFilesSelection, isMountRoot, isOwnPath, pluginOn, selectedEntries, writableAt } from './data/refs';
import { downloadFile, downloadZip } from './data/transfers';
import { baseName, type FileEntry } from './data/types';
import { startUploads } from './uploads';

function inSection(ctx: ActionContext): boolean {
  return ctx.section === 'files' && isFilesSelection(ctx);
}

function one(ctx: ActionContext): FileEntry | null {
  const entries = selectedEntries(ctx);
  return entries.length === 1 ? (entries[0] ?? null) : null;
}

/** The zip's name: the one folder's or file's name, or the folder they are in. */
export function zipName(entries: readonly FileEntry[]): string {
  const first = entries[0];
  if (entries.length === 1 && first) return `${first.name}.zip`;
  const folder = first ? parentPath(first.path) : '';
  return `${folder ? baseName(folder) : t('files.zipName')}.zip`;
}

/** Download: one file as itself, anything else as one zip. */
export async function downloadEntries(entries: readonly FileEntry[]): Promise<void> {
  const first = entries[0];
  if (!first) return;
  if (entries.length === 1 && !first.isDir) {
    await downloadFile(first.path, first.name);
    return;
  }
  await downloadZip(
    entries.map((entry) => entry.path),
    zipName(entries),
  );
}

/** Move or copy entries into a folder the person picks, asking about names already there. */
export async function transferEntries(kind: Transfer, entries: readonly FileEntry[], dest?: string): Promise<void> {
  const first = entries[0];
  if (!first) return;
  const target =
    dest ??
    (await pickFolder({
      title: t(kind === 'move' ? 'files.move.title' : 'files.copy.title', { count: entries.length, name: first.name }),
      confirmLabel: t(kind === 'move' ? 'files.move.here' : 'files.copy.here'),
      start: parentPath(first.path),
    }));
  if (target === null) return;
  const { plans, clashes, names } = await planTransfer(kind, entries, target);
  if (!plans.length) {
    toast({ message: t(kind === 'move' ? 'files.move.nothing' : 'files.copy.nothing', { folder: folderLabel(target) }), tone: 'warning' });
    return;
  }
  let choice: ConflictChoice = 'keep-both';
  // A copy into its own folder is a duplicate: it just gets a new name.
  const asked = clashes.filter((entry) => !(kind === 'copy' && parentPath(entry.path) === target));
  if (asked.length) {
    const answer = await askChoice<ConflictChoice>(
      t('files.clash.title', { count: asked.length }),
      t('files.clash.body', { count: asked.length, folder: folderLabel(target), name: asked[0]?.name ?? '' }),
      [
        { id: 'skip', label: t('files.clash.skip') },
        { id: 'keep-both', label: t('files.clash.keepBoth'), primary: true },
      ],
    );
    if (!answer) return;
    choice = answer;
  }
  await runTransfer(kind, resolveClashes(plans, names, choice), target);
}

/** Delete with Undo; a file open in the viewer closes to its folder. */
export function deleteEntries(entries: readonly FileEntry[]): void {
  const open = place.value.file;
  if (open && entries.some((entry) => entry.path === open.path)) navigate(folderUrl(parentPath(open.path)), { replace: true });
  deleteLater(entries);
}

async function copyLink(entry: FileEntry): Promise<void> {
  const url = new URL(entry.isDir ? folderUrl(entry.path) : fileUrl(entry.path), location.origin).toString();
  try {
    await navigator.clipboard.writeText(url);
    toast({ message: t('files.linkCopied'), tone: 'success' });
  } catch {
    toast({ message: t('files.linkCopyFailed'), tone: 'error' });
  }
}

const mayDelete = (entries: readonly FileEntry[]) => entries.every((entry) => changeable(entry) && allowed(entry.isDir ? 'folder_delete' : 'file_delete'));

/** Bytes handed over by another section (files.vault-save): a blob: URL, never a path on the server. */
function isBytesRef(ref: ActionContext['selection'][number]): boolean {
  return ref.kind === 'files.path' && typeof ref.url === 'string' && ref.url.startsWith('blob:');
}

/** Plain files of the person's own that they may delete (Move to Encrypted storage deletes the plain copy). */
function mayMoveIn(entries: readonly FileEntry[]): boolean {
  return entries.length > 0 && entries.every((entry) => !entry.isDir && isOwnPath(entry.path) && !entry.path.startsWith('.aird-vault/')) && mayDelete(entries);
}

/** The folder shown (nothing selected, no file open): where uploads and new folders go. */
function inFolder(ctx: ActionContext): boolean {
  return ctx.section === 'files' && inFiles.value && place.value.file === null;
}

type ShareAction = 'share.create' | 'share.add' | 'share.details';

/**
 * Sharing is the Share section's: its actions take Files' selection (refs of
 * kind 'files.path', a folder's url ending in '/') as it is. Files offers them
 * only once Share's code is there (FilesScreen asks for it), so they never
 * lead nowhere.
 */
function mayShare(ctx: ActionContext, id: ShareAction): boolean {
  return getAction(id) !== undefined && inSection(ctx) && allowed('file_share') && selectedEntries(ctx).every((entry) => isOwnPath(entry.path));
}

/** Runs one of Share's actions; when its dialog closes, the folders are read again, since it may have changed what is shared. */
async function runShare(id: ShareAction, ctx: ActionContext): Promise<void> {
  const folders = selectedEntries(ctx).map((entry) => parentPath(entry.path));
  try {
    await runActionById(id, ctx);
  } finally {
    invalidate(folders);
  }
}

/** "Send to chat": Chat picks the items up from where the old page left them. */
function sendToChat(entries: readonly FileEntry[]): void {
  writeRaw('aird.chat.pendingAttachBatch', JSON.stringify(entries.map((entry) => ({ path: entry.path, isDir: entry.isDir }))), 'session');
  navigate('/chat?attachBatch=1');
}

/** Pages outside the new app (or another section) load in full. */
function leaveTo(url: string): void {
  globalThis.location.assign(url);
}

const actions: readonly ActionDef[] = [
  {
    id: 'files.open',
    label: 'files.action.open',
    icon: 'folder-open',
    group: 'files',
    when: (ctx) => inSection(ctx) && one(ctx) !== null,
    run: (ctx) => {
      const entry = one(ctx);
      if (entry) navigate(entryUrl(entry));
      return Promise.resolve();
    },
  },
  {
    id: 'files.open-tab',
    label: 'files.action.openTab',
    icon: 'external-link',
    group: 'files',
    when: (ctx) => inSection(ctx) && one(ctx) !== null,
    run: (ctx) => {
      const entry = one(ctx);
      if (entry) globalThis.open(entryUrl(entry), '_blank', 'noopener');
      return Promise.resolve();
    },
  },
  {
    id: 'files.download',
    label: 'files.action.download',
    icon: 'download',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && allowed('file_download'),
    run: (ctx) => downloadEntries(selectedEntries(ctx)),
  },
  {
    id: 'files.share',
    label: 'files.action.share',
    icon: 'share',
    group: 'files',
    bulk: true,
    when: (ctx) => mayShare(ctx, 'share.create'),
    run: (ctx) => runShare('share.create', ctx),
  },
  {
    // Encrypted storage (flag e2ee), for other sections: bytes they opened on this
    // device (chat's end-to-end files) as files.path refs with a blob: url, saved encrypted.
    id: 'files.vault-save',
    label: 'files.action.vaultSave',
    icon: 'lock',
    group: 'files',
    bulk: true,
    when: (ctx) => useMe()?.flags['e2ee'] === true && ctx.selection.length > 0 && ctx.selection.every(isBytesRef),
    run: async (ctx) => {
      const { saveBytesFlow } = await import('./vault/flows');
      await saveBytesFlow(ctx.selection);
    },
  },
  {
    // Encrypted storage (flag e2ee): encrypt on this device, then delete the plain copies.
    id: 'files.vault-in',
    label: 'files.action.vaultIn',
    icon: 'lock',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && useMe()?.flags['e2ee'] === true && mayMoveIn(selectedEntries(ctx)),
    run: async (ctx) => {
      const { moveInFlow } = await import('./vault/flows');
      await moveInFlow(selectedEntries(ctx));
    },
  },
  {
    id: 'files.share-add',
    label: 'files.action.shareAdd',
    icon: 'plus',
    group: 'files',
    bulk: true,
    when: (ctx) => mayShare(ctx, 'share.add'),
    run: (ctx) => runShare('share.add', ctx),
  },
  {
    id: 'files.share-details',
    label: 'files.action.shareDetails',
    icon: 'link',
    group: 'files',
    // One shared item: the links it is in, where one can also be stopped.
    when: (ctx) => mayShare(ctx, 'share.details') && one(ctx)?.shared === true,
    run: (ctx) => runShare('share.details', ctx),
  },
  {
    id: 'files.send-chat',
    label: 'files.action.sendChat',
    icon: 'send',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && pluginOn('direct_messages'),
    run: (ctx) => {
      sendToChat(selectedEntries(ctx));
      return Promise.resolve();
    },
  },
  {
    id: 'files.onedrive',
    label: 'files.action.oneDrive',
    icon: 'cloud',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && pluginOn('onedrive_browser') && allowed('file_download') && !selectedEntries(ctx).some(isMountRoot),
    run: (ctx) => copyEntriesToOneDrive(selectedEntries(ctx), false),
  },
  {
    id: 'files.onedrive-to',
    label: 'files.action.oneDriveTo',
    icon: 'cloud',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && pluginOn('onedrive_browser') && allowed('file_download') && !selectedEntries(ctx).some(isMountRoot),
    run: (ctx) => copyEntriesToOneDrive(selectedEntries(ctx), true),
  },
  {
    id: 'files.move',
    label: 'files.action.move',
    icon: 'folder-input',
    shortcut: 'm',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && allowed('file_rename') && selectedEntries(ctx).every(changeable),
    run: (ctx) => transferEntries('move', selectedEntries(ctx)),
  },
  {
    id: 'files.copy',
    label: 'files.action.copy',
    icon: 'files',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && allowed('file_rename') && !selectedEntries(ctx).some(isMountRoot),
    run: (ctx) => transferEntries('copy', selectedEntries(ctx)),
  },
  {
    id: 'files.rename',
    label: 'files.action.rename',
    icon: 'pencil',
    shortcut: 'f2',
    group: 'files',
    when: (ctx) => {
      const entry = one(ctx);
      return inSection(ctx) && entry !== null && changeable(entry) && allowed('file_rename');
    },
    run: async (ctx) => {
      const entry = one(ctx);
      if (!entry) return;
      const to = await askRename(entry);
      // The viewer follows its file to the new name.
      if (to && place.value.file?.path === entry.path) navigate(fileUrl(to), { replace: true });
    },
  },
  {
    id: 'files.tags',
    label: 'files.action.tags',
    icon: 'tag',
    shortcut: 't',
    group: 'files',
    bulk: true,
    when: (ctx) => inSection(ctx) && selectedEntries(ctx).every((entry) => isOwnPath(entry.path)),
    run: async (ctx) => {
      await editTags(selectedEntries(ctx));
    },
  },
  {
    id: 'files.star',
    label: 'files.action.star',
    icon: 'star',
    shortcut: 's',
    group: 'files',
    when: (ctx) => {
      const entry = one(ctx);
      return inSection(ctx) && entry !== null && isOwnPath(entry.path) && allowed('favorites') && !favoriteSet.value.has(entry.path);
    },
    run: async (ctx) => {
      const entry = one(ctx);
      if (entry) await toggleFavorite(entry.path);
    },
  },
  {
    id: 'files.unstar',
    label: 'files.action.unstar',
    icon: 'star-off',
    shortcut: 's',
    group: 'files',
    when: (ctx) => {
      const entry = one(ctx);
      return inSection(ctx) && entry !== null && favoriteSet.value.has(entry.path);
    },
    run: async (ctx) => {
      const entry = one(ctx);
      if (entry) await toggleFavorite(entry.path);
    },
  },
  {
    id: 'files.edit',
    label: 'files.action.edit',
    icon: 'file-code',
    shortcut: 'e',
    group: 'files',
    when: (ctx) => {
      const entry = one(ctx);
      return inSection(ctx) && entry !== null && !entry.isDir && isEditable(entry.name) && writableAt(entry.path) && allowed('file_edit');
    },
    run: (ctx) => {
      const entry = one(ctx);
      if (entry) navigate(editUrl(entry.path));
      return Promise.resolve();
    },
  },
  {
    id: 'files.info',
    label: 'files.action.info',
    icon: 'info',
    shortcut: 'i',
    group: 'files',
    when: (ctx) => inSection(ctx) && one(ctx) !== null,
    run: async (ctx) => {
      const entry = one(ctx);
      if (entry) await showInfo(entry);
    },
  },
  {
    id: 'files.copy-link',
    label: 'files.action.copyLink',
    icon: 'link',
    group: 'files',
    when: (ctx) => inSection(ctx) && one(ctx) !== null,
    run: async (ctx) => {
      const entry = one(ctx);
      if (entry) await copyLink(entry);
    },
  },
  {
    id: 'files.delete',
    label: 'files.action.delete',
    icon: 'trash',
    shortcut: ['delete', '#'],
    group: 'files',
    bulk: true,
    danger: true,
    when: (ctx) => inSection(ctx) && mayDelete(selectedEntries(ctx)),
    run: (ctx) => {
      deleteEntries(selectedEntries(ctx));
      return Promise.resolve();
    },
  },
  {
    id: 'files.new-folder',
    label: 'files.action.newFolder',
    icon: 'folder-plus',
    shortcut: 'shift+n',
    group: 'files-folder',
    when: (ctx) => inFolder(ctx) && writableAt(place.value.folder) && allowed('folder_create'),
    run: async () => {
      const path = await askNewFolder(place.value.folder);
      if (path) toast({ message: t('files.newFolder.made', { name: baseName(path) }), tone: 'success', action: { label: t('files.openFolder'), run: () => navigate(folderUrl(path)) } });
    },
  },
  {
    id: 'files.upload',
    label: 'files.action.upload',
    icon: 'upload',
    shortcut: 'u',
    group: 'files-folder',
    when: (ctx) => inFolder(ctx) && writableAt(place.value.folder) && allowed('file_upload'),
    run: async () => {
      const folder = place.value.folder;
      await startUploads(folder, await chooseFiles({ multiple: true }));
    },
  },
  {
    id: 'files.upload-folder',
    label: 'files.action.uploadFolder',
    icon: 'folder-up',
    group: 'files-folder',
    when: (ctx) => inFolder(ctx) && writableAt(place.value.folder) && allowed('file_upload'),
    run: async () => {
      const folder = place.value.folder;
      await startUploads(folder, await chooseFiles({ folder: true }));
    },
  },
  {
    id: 'files.up',
    label: 'files.action.up',
    icon: 'corner-left-up',
    shortcut: ['backspace', 'alt+arrowup'],
    group: 'files-folder',
    when: (ctx) => ctx.section === 'files' && inFiles.value && (place.value.file !== null || place.value.folder !== ''),
    run: () => {
      const { file, folder } = place.value;
      navigate(folderUrl(file ? folder : parentPath(folder)));
      return Promise.resolve();
    },
  },
  {
    id: 'files.refresh',
    label: 'files.action.refresh',
    icon: 'refresh',
    shortcut: 'shift+r',
    group: 'files-folder',
    when: (ctx) => inFolder(ctx),
    run: async () => {
      const folder = place.value.folder;
      await loadFolder(folder, true);
      invalidate([folder]);
    },
  },
  {
    id: 'files.search',
    label: 'files.action.search',
    icon: 'search',
    group: 'files-folder',
    when: (ctx) => inFolder(ctx) && allowed('super_search'),
    run: () => {
      const folder = place.value.folder;
      leaveTo(folder ? `/search?path=${encodeURIComponent(folder)}` : '/search');
      return Promise.resolve();
    },
  },
  {
    id: 'files.gitlab',
    label: 'files.action.gitlab',
    icon: 'git-branch',
    group: 'files-folder',
    when: (ctx) => inFolder(ctx) && pluginOn('gitlab'),
    run: () => {
      const folder = place.value.folder;
      navigate(folder ? `/gitlab?path=${encodeURIComponent(folder)}` : '/gitlab');
      return Promise.resolve();
    },
  },
];

export default actions;
