// /files/<path>: a folder's contents, or a file's own page, at the old UI's
// URLs. Which one a path is comes from its folder's listing (read at once
// with the path itself, so a deep link waits for one answer, not two).
import { useEffect } from 'preact/hooks';
import { ensureAction } from '@actions';
import type { RouteProps } from '@contracts/section';
import { parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { Spinner } from '@kit/states';
import { Browser } from './browser/Browser';
import { loadFavorites } from './data/favorites';
import { folderState, loadFolder } from './data/folders';
import { finishOneDriveCopy } from './data/onedrive';
import { inFiles, place } from './data/place';
import { pluginOn } from './data/refs';
import { loadFileTags } from './data/tags';
import { hookPageExit } from './data/transfers';
import { cleanPath, type FileEntry } from './data/types';
import { registerFilesIcons } from './icons';
import { TransferPanel } from './transfers/TransferPanel';
import { Viewer } from './viewer/Viewer';

type Target = { readonly kind: 'folder' } | { readonly kind: 'file'; readonly entry: FileEntry } | { readonly kind: 'loading' };

/** Whether `path` is a folder or a file, once one of the two listings says so. */
function useTarget(path: string): Target {
  const parent = parentPath(path);
  const parentState = folderState(parent).value;
  const ownState = folderState(path).value;
  useEffect(() => {
    if (!path) return;
    // A file its folder already lists has no listing of its own: asking for
    // one would only fail (a 404 in the server's log).
    const listed = folderState(parent).peek().folder?.entries.find((item) => item.path === path);
    loadFolder(parent).catch(() => undefined);
    if (!listed || listed.isDir) loadFolder(path).catch(() => undefined);
  }, [path]);
  if (!path) return { kind: 'folder' };
  const entry = parentState.folder?.entries.find((item) => item.path === path) ?? null;
  if (entry) return entry.isDir ? { kind: 'folder' } : { kind: 'file', entry };
  if (ownState.folder) return { kind: 'folder' };
  // Wait while the folder's listing may still say. Once it is here without the
  // path, the path's own listing (never asked for when it was a listed file)
  // is no reason to wait.
  if (parentState.status === 'loading' || (ownState.status === 'loading' && !parentState.folder)) return { kind: 'loading' };
  // Neither listing has it: the folder view says why (gone, not allowed, failed).
  return { kind: 'folder' };
}

export default function FilesScreen({ params, query }: Readonly<RouteProps>) {
  registerFilesIcons();
  const path = cleanPath(params['path']);
  const starred = path === '' && query['starred'] !== undefined;
  const target = useTarget(path);

  useEffect(() => {
    inFiles.value = true;
    hookPageExit();
    // The top folder lists the mounts, which say what may change below them.
    loadFolder('').catch(() => undefined);
    loadFavorites().catch(() => undefined);
    // Rows show tags from the person's tag list, which follows every change at once.
    void loadFileTags();
    // "Share…", "Add to a share…" and "Show links…" show once the Share section's actions are here.
    for (const id of ['share.create', 'share.add', 'share.details']) void ensureAction(id);
    if (pluginOn('onedrive_browser')) void finishOneDriveCopy();
    return () => {
      inFiles.value = false;
    };
  }, []);
  useEffect(() => {
    if (target.kind === 'file') place.value = { folder: parentPath(target.entry.path), file: target.entry };
    else if (target.kind === 'folder') place.value = { folder: path, file: null };
  }, [path, target.kind, target.kind === 'file' ? target.entry : null]);

  let body;
  if (target.kind === 'loading') body = <Spinner label={t('files.loading')} />;
  else if (target.kind === 'file') body = <Viewer key={target.entry.path} entry={target.entry} query={query} />;
  else body = <Browser key={starred ? '*starred' : path} folder={path} starred={starred} query={query} />;

  return (
    <div class="files-screen">
      {body}
      <TransferPanel />
    </div>
  );
}
