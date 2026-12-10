// The folder's entries with how many comments and tickets each has. A folder
// opens like in Files; a file (or a folder's comments button) opens its
// comments beside the list, full screen on phones.
import { useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Panes } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { fileIcon, formatSize } from '@lib/files';
import { t } from '@shell';
import { NAMES_LIMIT } from '../data/api';
import type { Entry } from '../data/folder';
import { joinPath, parentPath, THIS_FOLDER } from '../data/paths';
import { Count, PlaceLink } from './bits';
import { EntryDetail } from './EntryDetail';
import { errorReason } from './errors';
import type { FolderModel, PageActions } from './model';

export interface FilesTabProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  /** The entry whose comments are open, THIS_FOLDER for the folder's own. */
  readonly open: string | null;
  readonly now: number;
}

function EntryRow({ entry, model, actions, open }: Readonly<{ entry: Entry; model: FolderModel; actions: PageActions; open: string | null }>) {
  const comments = model.counts.data?.[entry.name] ?? 0;
  const tickets = model.issues.data?.byName[entry.name]?.length ?? 0;
  const counts = (
    <span class="gitlab-row-counts">
      <Count count={tickets} icon="circle-dot" color="blue" label={t('gitlab.files.tickets', { count: tickets })} />
      <Count count={comments} icon="message-square" label={t('gitlab.files.comments', { count: comments })} />
    </span>
  );
  if (entry.isDir) {
    return (
      <li class="gitlab-row-wrap" data-open={open === entry.name ? '' : undefined}>
        <PlaceLink
          class="gitlab-row"
          href={actions.href({ path: entry.path, open: null, mr: null })}
          onGo={() => actions.go({ path: entry.path, open: null, mr: null })}
          label={t('gitlab.files.openFolder', { name: entry.name })}
        >
          <Icon name="folder" size={18} class="gitlab-row-icon" />
          <span class="gitlab-row-name">{entry.name}</span>
          {counts}
        </PlaceLink>
        <IconButton
          icon="message-square"
          label={t('gitlab.files.folderComments', { name: entry.name })}
          size="sm"
          pressed={open === entry.name}
          onClick={() => actions.go({ open: entry.name }, { push: open === null })}
        />
      </li>
    );
  }
  return (
    <li class="gitlab-row-wrap" data-open={open === entry.name ? '' : undefined}>
      <PlaceLink class="gitlab-row" href={actions.href({ open: entry.name })} onGo={() => actions.go({ open: entry.name }, { push: open === null })} current={open === entry.name}>
        <Icon name={fileIcon('', entry.name)} size={18} class="gitlab-row-icon" />
        <span class="gitlab-row-name">{entry.name}</span>
        <span class="gitlab-row-size">{formatSize(entry.size)}</span>
        {counts}
      </PlaceLink>
    </li>
  );
}

function EntryList({ model, actions, open }: Readonly<{ model: FolderModel; actions: PageActions; open: string | null }>) {
  const [filter, setFilter] = useState('');
  const entries = model.entries;
  if (entries.data === undefined && entries.status !== 'error') {
    return (
      <div class="gitlab-list" role="status" aria-label={t('gitlab.files.loading')}>
        <Skeleton lines={6} avatar />
      </div>
    );
  }
  if (entries.data === undefined) {
    return (
      <div class="gitlab-list">
        <ErrorState title={t('gitlab.files.failed')} body={errorReason(entries.error)} onRetry={entries.reload} />
        {model.path ? (
          <div class="flex justify-center">
            <PlaceLink class="link" href={actions.href({ path: parentPath(model.path), open: null })} onGo={() => actions.go({ path: parentPath(model.path), open: null })}>
              {t('gitlab.files.up')}
            </PlaceLink>
          </div>
        ) : null}
      </div>
    );
  }
  const needle = filter.trim().toLowerCase();
  const shown = needle ? entries.data.filter((entry) => entry.name.toLowerCase().includes(needle)) : entries.data;
  return (
    <div class="gitlab-list">
      {entries.data.length > 8 ? <SearchField label={t('gitlab.files.filter')} hideLabel placeholder={t('gitlab.files.filter')} value={filter} onValue={setFilter} size="sm" /> : null}
      <ul class="gitlab-rows" aria-label={t('gitlab.files.label')}>
        <li class="gitlab-row-wrap" data-open={open === THIS_FOLDER ? '' : undefined}>
          <PlaceLink
            class="gitlab-row gitlab-row-self"
            href={actions.href({ open: THIS_FOLDER })}
            onGo={() => actions.go({ open: THIS_FOLDER }, { push: open === null })}
            current={open === THIS_FOLDER}
          >
            <Icon name="message-square" size={18} class="gitlab-row-icon" />
            <span class="gitlab-row-name">{t('gitlab.files.thisFolder')}</span>
          </PlaceLink>
        </li>
        {model.path ? (
          <li class="gitlab-row-wrap">
            <PlaceLink class="gitlab-row" href={actions.href({ path: parentPath(model.path), open: null })} onGo={() => actions.go({ path: parentPath(model.path), open: null })}>
              <Icon name="folder-up" size={18} class="gitlab-row-icon" />
              <span class="gitlab-row-name">{t('gitlab.files.up')}</span>
            </PlaceLink>
          </li>
        ) : null}
        {shown.map((entry) => (
          <EntryRow key={entry.name} entry={entry} model={model} actions={actions} open={open} />
        ))}
      </ul>
      {entries.data.length === 0 ? <p class="gitlab-quiet gitlab-list-note">{t('gitlab.files.empty')}</p> : null}
      {entries.data.length > 0 && shown.length === 0 ? <p class="gitlab-quiet gitlab-list-note">{t('gitlab.files.noMatch', { text: filter.trim() })}</p> : null}
      {model.capped ? <p class="gitlab-footnote gitlab-list-note">{t('gitlab.files.capped', { count: NAMES_LIMIT })}</p> : null}
    </div>
  );
}

/** What is open beside the list: its path, whether it is a folder (null: the listing can't say yet), and whether the listing lacks it. */
function targetOf(model: FolderModel, open: string) {
  if (open === THIS_FOLDER) return { name: open, path: model.path, isDir: true, known: true };
  const listing = model.entries.data;
  const entry = listing?.find((item) => item.name === open) ?? null;
  // A name that isn't in the folder (renamed, or a typed URL) still opens: comments can outlive files.
  // Until the listing has loaded (or when it failed), nothing says it is missing.
  return { name: open, path: joinPath(model.path, open), isDir: entry ? entry.isDir : null, known: listing === undefined || entry !== null };
}

export function FilesTab({ model, actions, open, now }: FilesTabProps) {
  const target = open === null ? null : targetOf(model, open);
  return (
    <Panes
      class="gitlab-panes"
      list={<EntryList model={model} actions={actions} open={open} />}
      detail={
        target ? (
          <EntryDetail key={target.path} model={model} actions={actions} name={target.name} path={target.path} isDir={target.isDir} known={target.known} now={now} />
        ) : null
      }
      empty={<EmptyState icon="message-square" title={t('gitlab.files.pick')} body={t('gitlab.files.pickBody')} />}
    />
  );
}
