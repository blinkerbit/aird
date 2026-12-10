// Starting uploads into a folder: too-big files are named and left out, names
// already taken there are asked about (replace, keep both, or skip) instead
// of being replaced without a word, and dropped folders keep their shape.
import type { IncomingFile } from '@kit/drop';
import { toast } from '@kit/toast';
import { formatSize, joinPath, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { maxFileSize } from '@lib/legacy/transfers';
import { askChoice } from './dialogs';
import { folderState, loadFolder } from './data/folders';
import { folderLabel, freeName } from './data/ops';
import { transferEngine, uploadFile } from './data/transfers';
import { openTransfers } from './transfers/state';

type Clash = 'replace' | 'keep-both' | 'skip';

interface Upload {
  readonly file: File;
  /** Inside what was chosen: 'Holiday/day 1/beach.jpg', or just the name. */
  readonly path: string;
}

/** The first part of a path inside a dropped folder ('' for a loose file). */
function topFolder(path: string): string {
  const slash = path.indexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function renamedTop(path: string, top: string): string {
  return top + path.slice(path.indexOf('/'));
}

/** Where a dropped folder named `top` goes: its own name, a free one, or '' to skip it. Replace merges into the folder there. */
function folderTarget(top: string, names: Set<string>, choice: Clash): string {
  if (!names.has(top) || choice === 'replace') return top;
  return choice === 'keep-both' ? freeName(top, names) : '';
}

/** Where a loose file goes: its own name, a free one, or '' to skip it. */
function fileTarget(path: string, names: Set<string>, choice: Clash): string {
  if (!names.has(path) || choice === 'replace') return path;
  return choice === 'keep-both' ? freeName(path, names) : '';
}

/** Where one upload goes after the answer, or null to skip it. `intoFolder` names a dropped folder's place once for all its files. */
function placeUpload(upload: Upload, intoFolder: (top: string) => string, names: Set<string>, choice: Clash): Upload | null {
  const top = topFolder(upload.path);
  if (top) {
    const into = intoFolder(top);
    if (!into) return null;
    return into === top ? upload : { ...upload, path: renamedTop(upload.path, into) };
  }
  const path = fileTarget(upload.path, names, choice);
  if (!path) return null;
  names.add(path);
  return path === upload.path ? upload : { ...upload, path };
}

/** Uploads after the person's answer about names already there. */
export function applyClashChoice(uploads: readonly Upload[], taken: ReadonlySet<string>, choice: Clash): Upload[] {
  const names = new Set(taken);
  const tops = new Map<string, string>();
  const intoFolder = (top: string): string => {
    let into = tops.get(top);
    if (into === undefined) {
      into = folderTarget(top, names, choice);
      tops.set(top, into);
      names.add(into || top);
    }
    return into;
  };
  return uploads.flatMap((upload) => placeUpload(upload, intoFolder, names, choice) ?? []);
}

/** Names in `uploads` already taken in the folder: loose files, and dropped folders' top names. */
export function clashesIn(uploads: readonly Upload[], taken: ReadonlySet<string>): string[] {
  const names = new Set<string>();
  for (const upload of uploads) {
    const name = topFolder(upload.path) || upload.path;
    if (taken.has(name)) names.add(name);
  }
  return [...names];
}

async function askAboutClashes(clashes: readonly string[], folder: string): Promise<Clash | null> {
  const first = clashes[0] ?? '';
  return askChoice<Clash>(
    t('files.upload.clashTitle', { count: clashes.length }),
    clashes.length === 1 ? t('files.upload.clashOne', { name: first, folder: folderLabel(folder) }) : t('files.upload.clashMany', { count: clashes.length, folder: folderLabel(folder) }),
    [
      { id: 'skip', label: t('files.upload.skip') },
      { id: 'keep-both', label: t('files.upload.keepBoth') },
      { id: 'replace', label: t('files.upload.replace'), primary: true },
    ],
  );
}

/** Upload what came in (chosen or dropped) into `folder`. */
export async function startUploads(folder: string, incoming: readonly IncomingFile[]): Promise<void> {
  if (!incoming.length) return;
  try {
    await transferEngine();
  } catch {
    toast({ message: t('files.upload.engineFailed'), tone: 'error' });
    return;
  }
  const limit = maxFileSize();
  const tooBig = limit ? incoming.filter((item) => item.file.size > limit) : [];
  if (tooBig.length) {
    const first = tooBig[0];
    toast({
      message: tooBig.length === 1 && first ? t('files.upload.tooBigOne', { name: first.file.name, limit: formatSize(limit) }) : t('files.upload.tooBigMany', { count: tooBig.length, limit: formatSize(limit) }),
      tone: 'error',
    });
  }
  let uploads: Upload[] = incoming.filter((item) => !tooBig.includes(item)).map((item) => ({ file: item.file, path: item.path || item.file.name }));
  if (!uploads.length) return;

  await loadFolder(folder).catch(() => undefined);
  const taken = new Set((folderState(folder).value.folder?.entries ?? []).map((entry) => entry.name));
  const clashes = clashesIn(uploads, taken);
  if (clashes.length) {
    const choice = await askAboutClashes(clashes, folder);
    if (!choice) return;
    uploads = applyClashChoice(uploads, taken, choice);
    if (!uploads.length) return;
  }

  openTransfers();
  const outcomes = await Promise.all(uploads.map((upload) => uploadFile(upload.file, joinPath(folder, parentPath(upload.path)), upload.path.slice(upload.path.lastIndexOf('/') + 1))));
  const done = outcomes.filter((outcome) => outcome === 'done').length;
  const failed = outcomes.filter((outcome) => outcome === 'failed').length;
  if (failed) toast({ message: t('files.upload.someFailed', { failed, count: uploads.length }), tone: 'error', action: { label: t('files.transfers.show'), run: openTransfers } });
  else if (done) toast({ message: t('files.upload.done', { count: done, folder: folderLabel(folder) }), tone: 'success' });
}
