// A shared link's files: search, sort, pick some and download, or look at one
// in the browser. Folders fold away; files that are gone say so.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { SearchField, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState } from '@kit/states';
import { fileIcon, formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { formatInstant } from '@lib/time';
import { fileUrl } from './api';
import type { GuestFile, ShareInfo } from './boot';
import type { FileGroup, PreviewKind, SortBy } from './files';
import { baseName, commonFolder, groupByFolder, matchesText, previewKind, sortFiles } from './files';
import type { Preview } from './Preview';

/** Downloads start this far apart, so browsers don't drop any (the old page's pace). */
const STAGGER_MS = 450;

export function expiryDate(expires: string): number | null {
  if (!expires) return null;
  const at = Date.parse(/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(expires) ? expires : `${expires}Z`);
  return Number.isNaN(at) ? null : at;
}

function when(ms: number): string {
  return formatInstant(ms, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Save each file, one after another. */
export function downloadAll(sid: string, paths: readonly string[], click: (url: string, name: string) => void = clickLink): void {
  paths.forEach((path, index) => {
    setTimeout(() => click(fileUrl(sid, path, 'download'), baseName(path)), index * STAGGER_MS);
  });
}

function clickLink(url: string, name: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

type PreviewModule = { readonly Preview: typeof Preview };

interface Showing {
  readonly file: GuestFile;
  readonly open: boolean;
}

function title(share: ShareInfo, top: string): string {
  if (share.kind === 'tag') return t('public-share.list.tagTitle', { tag: share.tag });
  if (top) return baseName(top);
  return share.files.length === 1 ? baseName(share.files[0]?.path ?? '') : t('public-share.list.title');
}

function headIcon(share: ShareInfo): string {
  if (share.kind === 'tag') return 'tag';
  if (share.files.length === 1) return fileIcon('', share.files[0]?.path ?? '');
  return 'folder';
}

function ListHead({ share, top }: Readonly<{ share: ShareInfo; top: string }>) {
  const available = share.files.filter((file) => file.size !== null);
  const total = available.reduce((sum, file) => sum + (file.size ?? 0), 0);
  const expires = expiryDate(share.expires);
  return (
    <>
      <header class="share-guest-head">
        <Icon name={headIcon(share)} size={28} />
        <div class="share-guest-head-text">
          <h1 id="share-guest-title" class="share-guest-title">
            {title(share, top)}
          </h1>
          <p class="share-guest-facts">
            <span>{t('public-share.list.count', { count: available.length, size: formatSize(total) })}</span>
            {share.owner ? <span>{t('public-share.list.from', { name: share.owner })}</span> : null}
            {share.kind === 'dynamic' ? <span>{t('public-share.list.live')}</span> : null}
            {expires ? <span>{t('public-share.list.until', { when: when(expires) })}</span> : null}
          </p>
        </div>
      </header>
      {share.canEdit && share.signedIn ? (
        <p class="share-notice share-notice-info">
          <Icon name="pencil" size={16} />
          <span class="share-notice-text">{t('public-share.list.canEdit')}</span>
          <a class="btn kit-btn btn-sm btn-ghost" href={`/share?id=${encodeURIComponent(share.id)}`}>
            {t('public-share.list.manage')}
          </a>
        </p>
      ) : null}
    </>
  );
}

interface GroupProps {
  readonly sid: string;
  readonly group: FileGroup;
  /** Show the folder's heading (more than one folder). */
  readonly headed: boolean;
  readonly label: string;
  readonly open: boolean;
  readonly picked: ReadonlySet<string>;
  readonly onFold: () => void;
  readonly onPick: (paths: readonly string[], on: boolean) => void;
  readonly onPreview: (file: GuestFile) => void;
}

function Group({ sid, group, headed, label, open, picked, onFold, onPick, onPreview }: Readonly<GroupProps>) {
  const paths = group.files.filter((file) => file.size !== null).map((file) => file.path);
  const all = paths.length > 0 && paths.every((path) => picked.has(path));
  return (
    <section class="share-guest-group">
      {headed ? (
        <div class="share-guest-group-head">
          <input
            type="checkbox"
            class="checkbox checkbox-sm"
            checked={all}
            disabled={!paths.length}
            aria-label={t('public-share.list.pickFolder', { name: label })}
            onChange={(event) => onPick(paths, event.currentTarget.checked)}
          />
          <button type="button" class="share-guest-fold" aria-expanded={open} onClick={onFold}>
            <Icon name={open ? 'folder-open' : 'folder'} size={18} />
            <span class="share-guest-fold-name">{label}</span>
            <span class="share-muted">{t('public-share.list.folderCount', { count: group.files.length })}</span>
            <Icon name={open ? 'chevron-up' : 'chevron-down'} size={16} />
          </button>
        </div>
      ) : null}
      {open ? (
        <ul class="share-guest-files">
          {group.files.map((file) => (
            <FileRow key={file.path} sid={sid} file={file} picked={picked.has(file.path)} onPick={(on) => onPick([file.path], on)} onPreview={onPreview} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function toggled(set: ReadonlySet<string>, paths: readonly string[], on: boolean): ReadonlySet<string> {
  const next = new Set(set);
  for (const path of paths) {
    if (on) next.add(path);
    else next.delete(path);
  }
  return next;
}

export function ListView({ share }: Readonly<{ share: ShareInfo }>) {
  const [text, setText] = useState('');
  const [sort, setSort] = useState<SortBy>('name');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [viewer, setViewer] = useState<PreviewModule | null>(null);
  const [showing, setShowing] = useState<Showing | null>(null);
  const preview = (file: GuestFile) => {
    import('./Preview').then(
      (module) => {
        setViewer(module);
        setShowing({ file, open: true });
      },
      () => globalThis.open(fileUrl(share.id, file.path, 'raw'), '_blank', 'noopener'),
    );
  };

  const top = commonFolder(share.files.map((file) => file.path));
  const shown = sortFiles(share.files.filter((file) => matchesText(file, text)), sort);
  const groups = sort === 'name' ? groupByFolder(shown) : [{ folder: '', files: shown }];
  const choosable = shown.filter((file) => file.size !== null).map((file) => file.path);
  const allPicked = choosable.length > 0 && choosable.every((path) => picked.has(path));
  const label = (folder: string) => {
    if (!folder || folder === top) return title(share, top);
    return top && folder.startsWith(`${top}/`) ? folder.slice(top.length + 1) : folder;
  };
  const pick = (paths: readonly string[], on: boolean) => setPicked(toggled(picked, paths, on));
  const downloadLabel = picked.size ? t('public-share.list.downloadPicked', { count: picked.size }) : t('public-share.list.downloadAll', { count: choosable.length });

  if (share.files.length === 0) {
    return (
      <article class="share-guest-list" aria-labelledby="share-guest-title">
        <ListHead share={share} top={top} />
        <EmptyState icon="folder-open" title={t('public-share.list.emptyTitle')} body={t('public-share.list.emptyBody')} />
      </article>
    );
  }
  return (
    <article class="share-guest-list" aria-labelledby="share-guest-title">
      <ListHead share={share} top={top} />
      <div class="share-guest-tools">
        <SearchField label={t('public-share.list.search')} hideLabel placeholder={t('public-share.list.search')} value={text} onValue={setText} size="sm" class="share-guest-search" />
        <Select
          label={t('public-share.list.sort')}
          hideLabel
          size="sm"
          value={sort}
          onChange={setSort}
          options={[
            { value: 'name', label: t('public-share.list.sortName') },
            { value: 'newest', label: t('public-share.list.sortNewest') },
            { value: 'largest', label: t('public-share.list.sortLargest') },
          ]}
        />
        <Button variant="primary" size="sm" icon="download" disabled={choosable.length === 0 && picked.size === 0} onClick={() => downloadAll(share.id, picked.size ? [...picked] : choosable)}>
          {downloadLabel}
        </Button>
      </div>
      <label class="share-guest-pickall">
        <input type="checkbox" class="checkbox checkbox-sm" checked={allPicked} disabled={!choosable.length} onChange={(event) => pick(choosable, event.currentTarget.checked)} />
        <span>{t('public-share.list.pickAll')}</span>
      </label>
      {shown.length === 0 ? <EmptyState icon="search" title={t('public-share.list.noMatch')} /> : null}
      {groups.map((group) => (
        <Group
          key={group.folder || '.'}
          sid={share.id}
          group={group}
          headed={groups.length > 1}
          label={label(group.folder)}
          open={!folded.has(group.folder)}
          picked={picked}
          onFold={() => setFolded(toggled(folded, [group.folder], folded.has(group.folder) === false))}
          onPick={pick}
          onPreview={preview}
        />
      ))}
      {viewer && showing ? (
        <viewer.Preview sid={share.id} file={showing.file} open={showing.open} onClose={() => setShowing({ ...showing, open: false })} onClosed={() => setShowing(null)} />
      ) : null}
    </article>
  );
}

interface RowProps {
  readonly sid: string;
  readonly file: GuestFile;
  readonly picked: boolean;
  readonly onPick: (on: boolean) => void;
  readonly onPreview: (file: GuestFile) => void;
}

function FileRow({ sid, file, picked, onPick, onPreview }: Readonly<RowProps>) {
  const name = baseName(file.path);
  const gone = file.size === null;
  const kind = gone ? null : previewKind(file.path);
  return (
    <li class="share-guest-file" data-gone={gone ? 'true' : undefined}>
      <input type="checkbox" class="checkbox checkbox-sm" checked={picked} disabled={gone} aria-label={t('public-share.list.pick', { name })} onChange={(event) => onPick(event.currentTarget.checked)} />
      <Icon name={fileIcon('', name)} size={20} />
      <span class="share-guest-file-text">
        <FileName sid={sid} file={file} name={name} kind={kind} onPreview={onPreview} />
        <span class="share-guest-file-sub">
          {gone ? (
            <span>{t('public-share.list.gone')}</span>
          ) : (
            <>
              <span>{formatSize(file.size ?? 0)}</span>
              {file.modified ? <span>{when(file.modified * 1000)}</span> : null}
            </>
          )}
        </span>
      </span>
      {gone ? null : (
        <a class="btn kit-btn btn-sm btn-ghost kit-icon-btn" href={fileUrl(sid, file.path, 'download')} download={name} aria-label={t('public-share.list.download', { name })} title={t('public-share.list.download', { name })}>
          <Icon name="download" size={18} />
        </a>
      )}
    </li>
  );
}

interface NameProps {
  readonly sid: string;
  readonly file: GuestFile;
  readonly name: string;
  readonly kind: PreviewKind | null;
  readonly onPreview: (file: GuestFile) => void;
}

/** The file's name: opens it over the list (pictures, video, sound), in a new tab (PDF, text), or plain. */
function FileName({ sid, file, name, kind, onPreview }: Readonly<NameProps>) {
  if (kind === 'image' || kind === 'video' || kind === 'audio') {
    return (
      <button type="button" class="share-guest-file-name share-guest-link" onClick={() => onPreview(file)}>
        {name}
      </button>
    );
  }
  if (kind) {
    return (
      <a class="share-guest-file-name share-guest-link" href={fileUrl(sid, file.path, 'raw')} target="_blank" rel="noopener noreferrer">
        {name}
      </a>
    );
  }
  return <span class="share-guest-file-name">{name}</span>;
}
