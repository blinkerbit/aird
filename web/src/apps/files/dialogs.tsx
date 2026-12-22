// Files' dialogs: names (new folder, rename), what to do with names already
// taken, tags, and an entry's details.
import { useEffect, useState } from 'preact/hooks';
import { UserTagField, useUserTags } from '@shell/parts/tags';
import { Button } from '@kit/button';
import { TagChip } from '@kit/chip';
import { Dialog, openDialog, promptDialog, type DialogSlot } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { formatSize, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { AutoTagsPart } from './autotags';
import { failureOf, readFolderSize, type FolderSize } from './data/api';
import { fullDate, sizeText } from './data/format';
import { folderState, invalidate, loadFolder } from './data/folders';
import { categoryOf, type Category } from './data/kinds';
import { createFolder, explain, folderLabel, nameProblem, renameEntry } from './data/ops';
import { folderUrl } from './data/refs';
import { changeTags, commonTags, fileTags, loadFileTags, tagsOn, type FileTag } from './data/tags';
import type { FileEntry } from './data/types';

async function siblingsOf(folder: string): Promise<readonly FileEntry[]> {
  await loadFolder(folder).catch(() => undefined);
  return folderState(folder).value.folder?.entries ?? [];
}

/** Ask for a name and make the folder; its path, or null when cancelled. */
export async function askNewFolder(parent: string): Promise<string | null> {
  const siblings = await siblingsOf(parent);
  const name = await promptDialog({
    title: t('files.newFolder.title'),
    body: t('files.newFolder.body', { folder: folderLabel(parent) }),
    label: t('files.newFolder.label'),
    value: '',
    confirmLabel: t('files.newFolder.create'),
    validate: (text) => nameProblem(text, siblings),
  });
  if (name === null) return null;
  try {
    return await createFolder(parent, name);
  } catch (error) {
    toast({ message: t('files.newFolder.failed', { reason: explain(failureOf(error)) }), tone: 'error' });
    return null;
  }
}

/** Ask for a new name and rename; the new path, or null when cancelled or refused. */
export async function askRename(entry: FileEntry): Promise<string | null> {
  const siblings = await siblingsOf(parentPath(entry.path));
  const name = await promptDialog({
    title: t(entry.isDir ? 'files.rename.folderTitle' : 'files.rename.fileTitle'),
    label: t('files.rename.label'),
    value: entry.name,
    confirmLabel: t('files.rename.confirm'),
    validate: (text) => (text.trim() === entry.name ? null : nameProblem(text, siblings, entry.path)),
  });
  if (name === null || name.trim() === entry.name) return null;
  try {
    return await renameEntry(entry, name);
  } catch (error) {
    const reason = error instanceof Error && !('code' in error) ? error.message : explain(failureOf(error));
    toast({ message: t('files.rename.failed', { reason }), tone: 'error' });
    return null;
  }
}

// -- Choosing between a few answers ----------------------------------------------------

export interface Choice<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly primary?: boolean;
}

function ChoiceDialog<T extends string>({ slot, title, body, choices }: Readonly<{ slot: DialogSlot<T>; title: string; body: string; choices: readonly Choice<T>[] }>) {
  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={title}
      description={body}
      size="sm"
      initialFocus="[data-primary]"
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          {choices.map((choice) => (
            <Button key={choice.id} variant={choice.primary ? 'primary' : 'secondary'} data-primary={choice.primary ? '' : undefined} onClick={() => slot.done(choice.id)}>
              {choice.label}
            </Button>
          ))}
        </>
      }
    />
  );
}

/** Ask which of `choices` to take; null when cancelled. */
export function askChoice<T extends string>(title: string, body: string, choices: readonly Choice<T>[]): Promise<T | null> {
  return openDialog<T>((slot) => <ChoiceDialog slot={slot} title={title} body={body} choices={choices} />);
}

// -- Tags --------------------------------------------------------------------------------

function InheritedTags({ inherited }: Readonly<{ inherited: readonly { tag: FileTag; from: string }[] }>) {
  if (!inherited.length) return null;
  return (
    <div class="files-tags-inherited">
      <p class="files-hint">{t('files.tags.inherited')}</p>
      <ul class="flex flex-wrap gap-1">
        {inherited.map(({ tag, from }) => (
          <li key={tag.id} title={t('files.tags.from', { folder: folderLabel(from) })}>
            <TagChip tag={{ id: String(tag.id), name: tag.name, color: tag.color }} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function TagsDialog({ slot, entries }: Readonly<{ slot: DialogSlot<boolean>; entries: readonly FileEntry[] }>) {
  const paths = entries.map((entry) => entry.path);
  const single = paths.length === 1 ? (paths[0] ?? '') : null;
  const [initial] = useState(() => (single !== null ? tagsOn(single).own : commonTags(paths)).map((tag) => tag.id));
  const tags = useUserTags(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const first = entries[0];

  const save = async () => {
    setError(null);
    if (!tags.send) {
      slot.done(false);
      return;
    }
    setSaving(true);
    try {
      const ids = await tags.ids();
      const add = ids.filter((id) => !initial.includes(id));
      const remove = initial.filter((id) => !ids.includes(id));
      const failed = await changeTags(paths, add, remove);
      invalidate([...new Set(paths.map(parentPath))]);
      if (failed) toast({ message: t('files.tags.someFailed', { count: failed }), tone: 'error' });
      slot.done(true);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : t('core.error.generic'));
      throw problem;
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={slot.open}
      onClose={() => {
        // Escape (and ×) wait while the tags are being saved.
        if (!saving) slot.done(null);
      }}
      onClosed={slot.closed}
      title={single !== null && first ? t('files.tags.titleOne', { name: first.name }) : t('files.tags.titleMany', { count: entries.length })}
      size="md"
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" onClick={save}>
            {t('files.tags.save')}
          </Button>
        </>
      }
    >
      <div class="flex flex-col gap-3">
        <UserTagField tags={tags} hint={single !== null ? t('files.tags.hint') : t('files.tags.hintMany')} />
        {single !== null ? <InheritedTags inherited={tagsOn(single, fileTags.value.tags).inherited} /> : null}
        {single !== null && first ? <AutoTagsPart entry={first} /> : null}
        {error ? (
          <p class="files-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** "Folder", the file's type ("Picture"), or just "File". */
function kindLabel(entry: FileEntry, category: Category | null): string {
  if (entry.isDir) return t('files.info.folder');
  return category ? t(`files.type.${category}`) : t('files.info.file');
}

/** Edit the tags on entries (their own; folders' tags count for what they hold). */
export async function editTags(entries: readonly FileEntry[]): Promise<boolean> {
  if (!entries.length) return false;
  await loadFileTags(true);
  return (await openDialog<boolean>((slot) => <TagsDialog slot={slot} entries={entries} />)) ?? false;
}

// -- Details ------------------------------------------------------------------------------

function FolderSizeRow({ path }: Readonly<{ path: string }>) {
  const [size, setSize] = useState<FolderSize | null>(null);
  const [state, setState] = useState<'idle' | 'counting' | 'failed'>('idle');
  useEffect(() => {
    const stop = new AbortController();
    setState('counting');
    readFolderSize(path, stop.signal).then(
      (found) => {
        setSize(found);
        setState('idle');
      },
      () => {
        if (!stop.signal.aborted) setState('failed');
      },
    );
    return () => stop.abort();
  }, [path]);
  if (size) return <dd>{t('files.info.folderSize', { size: formatSize(size.bytes), count: size.files })}</dd>;
  return <dd class="files-hint">{state === 'failed' ? t('files.info.sizeFailed') : t('files.info.counting')}</dd>;
}

function InfoDialog({ slot, entry }: Readonly<{ slot: DialogSlot<true>; entry: FileEntry }>) {
  const { own, inherited } = tagsOn(entry.path, fileTags.value.tags);
  const folder = parentPath(entry.path);
  const category = entry.isDir ? null : categoryOf(entry.name);
  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={entry.name}
      size="sm"
      footer={
        <Button variant="primary" onClick={() => slot.done(true)}>
          {t('files.info.done')}
        </Button>
      }
    >
      <dl class="files-info">
        <dt>{t('files.info.kind')}</dt>
        <dd>
          <Icon name={entry.isDir ? 'folder' : 'file'} size={14} /> {kindLabel(entry, category)}
        </dd>
        <dt>{t('files.info.size')}</dt>
        {entry.isDir ? <FolderSizeRow path={entry.path} /> : <dd>{t('files.info.bytes', { size: sizeText(entry), bytes: entry.size })}</dd>}
        <dt>{t('files.info.modified')}</dt>
        <dd>{fullDate(entry.modified) || '—'}</dd>
        <dt>{t('files.info.where')}</dt>
        <dd>
          <a href={folderUrl(folder)} onClick={() => slot.done(true)}>
            {folderLabel(folder)}
          </a>
        </dd>
        <dt>{t('files.info.shared')}</dt>
        {entry.shared ? (
          <dd>
            {t('files.info.sharedYes')}{' '}
            <a href={`/share?path=${encodeURIComponent(entry.path)}`} onClick={() => slot.done(true)}>
              {t('files.info.openShares')}
            </a>
          </dd>
        ) : (
          <dd>{t('files.info.sharedNo')}</dd>
        )}
        {own.length || inherited.length ? (
          <>
            <dt>{t('files.info.tags')}</dt>
            <dd class="flex flex-wrap gap-1">
              {[...own, ...inherited.map((item) => item.tag)].map((tag) => (
                <TagChip key={tag.id} tag={{ id: String(tag.id), name: tag.name, color: tag.color }} />
              ))}
            </dd>
          </>
        ) : null}
      </dl>
    </Dialog>
  );
}

/** An entry's details: kind, size (a folder's counted on the server), date, place, tags. */
export async function showInfo(entry: FileEntry): Promise<void> {
  void loadFileTags();
  await openDialog<true>((slot) => <InfoDialog slot={slot} entry={entry} />);
}
