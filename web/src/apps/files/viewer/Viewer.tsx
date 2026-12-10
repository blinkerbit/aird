// A file's own page (/files/Work/report.pdf): a header with the way back to
// its folder, its name, previous/next in the folder, Download, Edit and the
// rest of its actions; then the file itself, shown the way its kind allows.
import { useEffect, useState } from 'preact/hooks';
import { isTyping, setSelection } from '@actions';
import { Button, IconButton } from '@kit/button';
import { useBreakpoint } from '@kit/layout';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { formatSize, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { navigate, useSetting } from '@shell';
import { downloadEntries } from '../actions';
import { folderState, visibleEntries } from '../data/folders';
import { fullDate } from '../data/format';
import { isEditable, previewOf, type Preview } from '../data/kinds';
import { folderLabel } from '../data/ops';
import { allowed, editUrl, fileUrl, folderUrl, refOf, writableAt } from '../data/refs';
import { parseSort, sortEntries } from '../data/sort';
import type { FileEntry } from '../data/types';
import { entryMenu } from '../browser/menus';
import { LiveTail } from './LiveTail';
import { ImageView, NoPreview, PdfView, PlayerView } from './MediaViews';
import { TextView } from './TextView';

export interface ViewerProps {
  readonly entry: FileEntry;
  readonly query: Readonly<Record<string, string | undefined>>;
}

/** The files next to this one, in the folder's order; pictures and videos step through their own kind only. */
function useNeighbours(entry: FileEntry): { prev: FileEntry | null; next: FileEntry | null } {
  const folder = parentPath(entry.path);
  const state = folderState(folder).value;
  const [sort] = useSetting<string | undefined>('files.sort');
  const [showHidden] = useSetting<boolean | undefined>('files.hidden');
  const kind = previewOf(entry.name);
  const media = kind === 'image' || kind === 'video';
  const files = sortEntries(
    visibleEntries(state, folder).filter((item) => {
      if (item.isDir) return false;
      if (!showHidden && item.name.startsWith('.') && item.path !== entry.path) return false;
      if (!media) return true;
      const other = previewOf(item.name);
      return other === 'image' || other === 'video';
    }),
    parseSort(sort),
  );
  const at = files.findIndex((item) => item.path === entry.path);
  if (at < 0) return { prev: null, next: null };
  return { prev: files[at - 1] ?? null, next: files[at + 1] ?? null };
}

function Body({ entry, query, kind, onKind }: Readonly<ViewerProps & { kind: Preview | 'tail'; onKind: (kind: Preview | 'tail') => void }>) {
  switch (kind) {
    case 'tail':
      return <LiveTail entry={entry} onClose={() => onKind('text')} />;
    case 'text':
      return <TextView entry={entry} query={query} onFollow={() => onKind('tail')} onBinary={() => onKind('none')} />;
    case 'image':
      return <ImageView key={entry.path} entry={entry} />;
    case 'pdf':
      return <PdfView entry={entry} />;
    case 'video':
    case 'audio':
      return <PlayerView entry={entry} kind={kind} />;
    default:
      return <NoPreview entry={entry} onText={entry.size <= 50 * 1024 * 1024 ? () => onKind('text') : undefined} />;
  }
}

/** "Open" means nothing for the file already open. */
function notOpen(item: MenuEntry): boolean {
  return item.kind === 'separator' || item.kind === 'heading' || item.id !== 'files.open';
}

function DownloadButton({ entry, phone }: Readonly<{ entry: FileEntry; phone: boolean }>) {
  const run = () => downloadEntries([entry]);
  if (phone) return <IconButton icon="download" label={t('files.action.download')} onClick={run} />;
  return (
    <Button size="sm" variant="secondary" icon="download" onClick={run}>
      {t('files.action.download')}
    </Button>
  );
}

export function Viewer({ entry, query }: Readonly<ViewerProps>) {
  const phone = useBreakpoint() === 'phone';
  const natural = previewOf(entry.name);
  const [kind, setKind] = useState<Preview | 'tail'>(query['stream'] !== undefined && natural === 'text' ? 'tail' : natural);
  const { prev, next } = useNeighbours(entry);
  const folder = parentPath(entry.path);

  // The open file is what shortcuts and the command bar act on.
  useEffect(() => {
    setSelection([refOf(entry)]);
    return () => setSelection([]);
  }, [entry.path]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTyping(event) || event.ctrlKey || event.metaKey || event.altKey) return;
      const textLike = kind === 'text' || kind === 'tail';
      if (event.key === 'ArrowLeft' && prev && !textLike) navigate(fileUrl(prev.path), { replace: true });
      else if (event.key === 'ArrowRight' && next && !textLike) navigate(fileUrl(next.path), { replace: true });
      else return;
      event.preventDefault();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [prev?.path, next?.path, kind]);

  const canEdit = isEditable(entry.name) && writableAt(entry.path) && allowed('file_edit');
  const meta = [formatSize(entry.size), entry.modified ? fullDate(entry.modified) : ''].filter(Boolean).join(' · ');
  return (
    <div class={`files-viewer files-viewer-${kind}`}>
      <header class="files-viewer-head">
        <IconButton icon="arrow-left" label={t('files.viewer.back', { folder: folderLabel(folder) })} shortcut="Backspace" onClick={() => navigate(folderUrl(folder))} />
        <div class="files-viewer-title">
          <h1 class="files-name" title={entry.name}>
            {entry.name}
          </h1>
          {phone ? null : <span class="files-viewer-meta">{meta}</span>}
        </div>
        <span class="files-viewer-nav">
          <IconButton icon="chevron-left" label={prev ? t('files.viewer.prev', { name: prev.name }) : t('files.viewer.noPrev')} disabled={!prev} onClick={() => prev && navigate(fileUrl(prev.path), { replace: true })} />
          <IconButton icon="chevron-right" label={next ? t('files.viewer.next', { name: next.name }) : t('files.viewer.noNext')} disabled={!next} onClick={() => next && navigate(fileUrl(next.path), { replace: true })} />
        </span>
        {allowed('file_download') ? <DownloadButton entry={entry} phone={phone} /> : null}
        {canEdit && !phone ? (
          <Button size="sm" variant="ghost" icon="pencil" onClick={() => navigate(editUrl(entry.path))}>
            {t('files.action.edit')}
          </Button>
        ) : null}
        <MenuButton label={t('files.viewer.more')} size="sm" entries={entryMenu([entry]).filter(notOpen)} />
      </header>
      <div class="files-viewer-body">
        <Body entry={entry} query={query} kind={kind} onKind={setKind} />
      </div>
    </div>
  );
}
