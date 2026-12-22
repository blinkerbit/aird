// 🔒 Encrypted storage in Files: /files/.aird-vault[/@owner]/<folder>[/<file>].
// Everything is opened on this device; the server only keeps ciphertext and
// sealed folder lists. WebDAV, aird-cli and the server's own features
// (thumbnails, search, zips, previews) can't open it, and the screen says so.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { chooseFiles, DropHint, useFileDrop } from '@kit/drop';
import { LockedNotice } from '@kit/e2ee';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { encodePath, formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { navigate } from '@shell';
import { registerFilesIcons } from '../icons';
import { TransferPanel } from '../transfers/TransferPanel';
import { startVaultCatchUp } from './catchup';
import { deleteFolderTree, e2eeLib, folderSignal, knownSharedName, listSharedWithMe, loadFolder, makeFolder, me, sharedName, type FolderView, type SharedRow } from './data';
import { syncNames } from './feed';
import { deleteFile, downloadEntry, readThumb, renameItem, uploadFiles } from './ops';
import { ROOT, sortedEntries, vaultPath, vaultPlace, type Entry, type FileEntry } from './model';
import { isTextLike } from './text';
import { VaultViewer } from './VaultViewer';

const urlOf = (owner: string, folder: string, object = '') =>
  `/files/${encodePath(vaultPath({ owner: owner === me() ? '' : owner, folder: folder === ROOT && owner === me() && !object ? '' : folder, object }))}`;

/** The e2ee state on this page: null while it starts. */
function useKeysState(): string | null {
  const [state, setState] = useState<string | null>(null);
  useEffect(() => {
    let stop: (() => void) | null = null;
    let live = true;
    e2eeLib().then(
      (lib) => {
        if (!live) return;
        stop = lib.e2ee.state.subscribe((value) => setState(value));
      },
      () => live && setState('failed'),
    );
    return () => {
      live = false;
      stop?.();
    };
  }, []);
  return state;
}

export function VaultScreen({ path }: Readonly<{ path: string; query: Readonly<Record<string, string>> }>) {
  registerFilesIcons();
  const keys = useKeysState();
  // This device's search catches up in the background (also started on every page by ./AlwaysOn).
  useEffect(() => {
    startVaultCatchUp();
  }, []);
  const place = vaultPlace(path) ?? { owner: '', folder: '', object: '' };
  const owner = place.owner || me();
  const folder = place.folder || ROOT;
  let body;
  if (keys === null) body = <Spinner label={t('files.loading')} />;
  else if (keys === 'failed') body = <ErrorState title={t('files.vault.failed')} onRetry={() => location.reload()} />;
  else if (keys !== 'on') body = <LockedNotice reason={keys === 'off' || keys === 'disabled' ? 'off' : 'locked'} />;
  else body = <VaultFolder key={`${owner}/${folder}`} owner={owner} folder={folder} object={place.object} />;
  return (
    <div class="files-screen vault-screen">
      {body}
      <TransferPanel />
    </div>
  );
}

function VaultFolder({ owner, folder, object }: Readonly<{ owner: string; folder: string; object: string }>) {
  const state = folderSignal(owner, folder).value;
  useEffect(() => {
    void loadFolder(owner, folder);
  }, [owner, folder]);

  if (state.status === 'loading') return <Spinner label={t('files.loading')} />;
  if (state.status === 'missing') return <EmptyState icon="lock" title={t('files.vault.missing')} body={t('files.vault.missingBody')} />;
  if (state.status === 'locked') return <LockedNotice reason={state.reason === 'pending' ? 'locked' : state.reason} />;
  if (state.status === 'error') return <ErrorState title={t('files.vault.failed')} body={state.code} onRetry={() => void loadFolder(owner, folder)} />;
  const view = state.view;
  if (object) {
    const entry = view.manifest.entries[object];
    if (entry?.kind === 'file') return <VaultViewer view={view} id={object} entry={entry} back={urlOf(owner, folder)} />;
  }
  return <FolderList view={view} />;
}

function Notice() {
  return (
    <p class="vault-notice" role="note">
      <Icon name="shield" size={16} />
      <span>{t('files.vault.notice')}</span>
    </p>
  );
}

function Thumb({ view, entry }: Readonly<{ view: FolderView; entry: FileEntry }>) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    readThumb(view, entry).then(
      (blob) => {
        if (!live || !blob) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      },
      () => undefined,
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [entry.thumb]);
  if (!src) return <Icon name={iconOf(entry)} size={20} />;
  return <img class="vault-thumb" src={src} alt="" width={32} height={32} />;
}

function iconOf(entry: Entry): string {
  if (entry.kind === 'folder') return 'folder';
  if (entry.type.startsWith('image/')) return 'image';
  if (entry.type.startsWith('video/')) return 'film';
  if (entry.type.startsWith('audio/')) return 'music';
  if (entry.type === 'application/pdf' || isTextLike(entry.name, entry.type)) return 'file-text';
  return 'file';
}

const when = (ms: number) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

async function askName(title: string, value = ''): Promise<string | null> {
  const name = await promptDialog({ title, label: t('files.vault.nameLabel'), value, validate: (text) => (text.trim() && !/[\\/]/.test(text) ? null : t('files.vault.nameInvalid')) });
  return name?.trim() || null;
}

function failed(error: unknown): void {
  toast({ message: t('files.vault.actionFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
}

function rowMenu(view: FolderView, id: string, entry: Entry): MenuEntry[] {
  const own = view.owner === me();
  const items: MenuEntry[] = [];
  if (entry.kind === 'file') {
    items.push({ id: 'open', label: t('files.vault.open'), icon: 'eye', run: () => navigate(urlOf(view.owner, view.folder, id)) });
    items.push({ id: 'download', label: t('files.vault.download'), icon: 'download', run: () => downloadEntry(view, id) });
    if (own && isTextLike(entry.name, entry.type)) items.push({ id: 'edit', label: t('files.vault.edit'), icon: 'pencil', run: () => navigate(`${urlOf(view.owner, view.folder, id)}?edit=1`) });
  } else {
    items.push({ id: 'open', label: t('files.vault.open'), icon: 'folder-open', run: () => navigate(urlOf(view.owner, id)) });
    items.push({ id: 'zip', label: t('files.vault.zip'), icon: 'file-archive', run: () => zipFolder(view, id, entry.name) });
  }
  if (!own) return items;
  items.push({
    id: 'rename',
    label: t('files.vault.rename'),
    icon: 'pencil',
    run: async () => {
      const name = await askName(t('files.vault.rename'), entry.name);
      if (name && name !== entry.name) await renameItem(view.folder, id, name).catch(failed);
    },
  });
  items.push({
    id: 'share',
    label: entry.kind === 'folder' ? t('files.vault.share') : t('files.vault.shareLink'),
    icon: entry.kind === 'folder' ? 'users' : 'link',
    run: async () => {
      const { openShareDialog } = await import('./ShareDialog');
      await openShareDialog(view, entry.kind === 'folder' ? { folder: id } : { files: [id] });
    },
  });
  if (entry.kind === 'file') {
    items.push({
      id: 'moveOut',
      label: t('files.vault.moveOut'),
      icon: 'lock-open',
      run: async () => {
        const { moveOutFlow } = await import('./flows');
        await moveOutFlow(view, id, entry);
      },
    });
  }
  items.push({ kind: 'separator' });
  items.push({
    id: 'delete',
    label: t('files.vault.delete'),
    icon: 'trash',
    danger: true,
    run: async () => {
      const ok = await confirmDialog({
        title: t('files.vault.deleteTitle', { name: entry.name }),
        body: entry.kind === 'folder' ? t('files.vault.deleteFolderBody') : t('files.vault.deleteBody'),
        confirmLabel: t('files.vault.delete'),
        danger: true,
      });
      if (!ok) return;
      try {
        if (entry.kind === 'folder') await deleteFolderTree(id, view.folder);
        else await deleteFile(view.folder, id);
        toast({ message: t('files.vault.deleted', { name: entry.name }), tone: 'success' });
      } catch (error) {
        failed(error);
      }
    },
  });
  return items;
}

async function zipFolder(view: FolderView, folder: string, name: string): Promise<void> {
  const { readFolder } = await import('./data');
  const { downloadFolderZip } = await import('./zip');
  const target = folder === view.folder ? view : await readFolder(view.owner, folder, { fresh: true });
  const outcome = await downloadFolderZip(target, name);
  if (outcome === 'failed') toast({ message: t('files.vault.zipFailed'), tone: 'error' });
  else if (outcome === 'too_big') toast({ message: t('files.vault.zipTooBig'), tone: 'warning' });
}

interface Hit {
  readonly title: string;
  readonly url: string;
}

function useContentSearch(needle: string): readonly Hit[] {
  const [hits, setHits] = useState<readonly Hit[]>([]);
  useEffect(() => {
    if (needle.trim().length < 2) {
      setHits([]);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      e2eeLib()
        .then((lib) => lib.search.query(needle, { kinds: ['vault'], limit: 30 }))
        .then((found) => live && setHits(found.map((hit) => ({ title: hit.title ?? hit.id, url: hit.url }))))
        .catch(() => live && setHits([]));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [needle]);
  return hits;
}

function Crumbs({ atRoot, title }: Readonly<{ atRoot: boolean; title: string }>) {
  return (
    <nav class="vault-crumbs" aria-label={t('files.vault.where')}>
      <a href="/files/" class="vault-crumb">{t('files.home')}</a>
      <Icon name="chevron-right" size={14} />
      {atRoot ? (
        <span class="vault-crumb is-here"><Icon name="lock" size={14} /> {title}</span>
      ) : (
        <>
          <a href={urlOf(me(), ROOT)} class="vault-crumb"><Icon name="lock" size={14} /> {t('files.vault.title')}</a>
          <Icon name="chevron-right" size={14} />
          <span class="vault-crumb is-here">{title}</span>
        </>
      )}
    </nav>
  );
}

function moreMenu(view: FolderView, title: string, empty: boolean, atRoot: boolean): MenuEntry[] {
  const items: MenuEntry[] = [{ id: 'zip', label: t('files.vault.zipAll'), icon: 'file-archive', disabled: empty, run: () => zipFolder(view, view.folder, title) }];
  if (view.owner !== me()) return items;
  items.push({
    id: 'link',
    label: t('files.vault.folderLink'),
    icon: 'link',
    run: async () => {
      const { openShareDialog } = await import('./ShareDialog');
      await openShareDialog(view, { folder: view.folder, linkOnly: atRoot });
    },
  });
  return items;
}

interface ToolsProps {
  readonly view: FolderView;
  readonly title: string;
  readonly empty: boolean;
  readonly needle: string;
  readonly onNeedle: (value: string) => void;
  readonly upload: (incoming: readonly { readonly file: File }[]) => void;
}

function Tools({ view, title, empty, needle, onNeedle, upload }: Readonly<ToolsProps>) {
  const own = view.owner === me();
  const atRoot = own && view.folder === ROOT;
  const up = view.manifest.parent ?? view.parent;
  return (
    <div class="vault-tools">
      {up && !atRoot ? <IconButton icon="corner-left-up" label={t('files.vault.up')} variant="ghost" onClick={() => navigate(urlOf(view.owner, up))} /> : null}
      <SearchField label={t('files.vault.search')} hideLabel value={needle} onValue={onNeedle} placeholder={t('files.vault.searchHint')} size="sm" />
      {own ? (
        <>
          <Button icon="upload" variant="primary" onClick={async () => upload(await chooseFiles({ multiple: true }))}>
            {t('files.vault.upload')}
          </Button>
          <Button
            icon="folder-plus"
            variant="secondary"
            onClick={async () => {
              const name = await askName(t('files.vault.newFolder'));
              if (name) await makeFolder(view.folder, name).catch(failed);
            }}
          >
            {t('files.vault.newFolder')}
          </Button>
        </>
      ) : null}
      <MenuButton label={t('files.vault.more')} entries={moreMenu(view, title, empty, atRoot)} />
    </div>
  );
}

function Hits({ hits }: Readonly<{ hits: readonly Hit[] }>) {
  if (!hits.length) return null;
  return (
    <section class="vault-hits" aria-label={t('files.vault.hits')}>
      <h2 class="vault-heading">{t('files.vault.hits')}</h2>
      <ul>
        {hits.map((hit) => (
          <li key={hit.url}>
            <a href={hit.url} class="vault-hit">
              <Icon name="file-text" size={16} /> {hit.title}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Row({ view, id, entry }: Readonly<{ view: FolderView; id: string; entry: Entry }>) {
  const file = entry.kind === 'file' ? entry : null;
  return (
    <li class="vault-row">
      <a class="vault-row-main" href={file ? urlOf(view.owner, view.folder, id) : urlOf(view.owner, id)}>
        <span class="vault-row-icon">{file?.thumb ? <Thumb view={view} entry={file} /> : <Icon name={iconOf(entry)} size={20} />}</span>
        <span class="vault-row-name">{entry.name}</span>
        <span class="vault-row-size">{file ? formatSize(file.size) : ''}</span>
        <span class="vault-row-date">{file ? when(file.mtime) : ''}</span>
      </a>
      <MenuButton label={t('files.vault.actions', { name: entry.name })} entries={rowMenu(view, id, entry)} variant="ghost" size="sm" />
    </li>
  );
}

function uploadInto(folder: string, incoming: readonly { readonly file: File }[]): void {
  const files = incoming.map((item) => item.file);
  if (!files.length) return;
  void uploadFiles(folder, files).then((report) => {
    if (report.failed) toast({ message: t('files.vault.uploadFailed', { count: report.failed }), tone: 'error' });
    else if (report.done) toast({ message: t('files.vault.uploaded', { count: report.done }), tone: 'success' });
  });
}

function FolderList({ view }: Readonly<{ view: FolderView }>) {
  const own = view.owner === me();
  const atRoot = own && view.folder === ROOT;
  const root = useRef<HTMLDivElement>(null);
  const [needle, setNeedle] = useState('');
  const entries = useMemo(() => sortedEntries(view.manifest), [view.manifest]);
  const lower = needle.toLowerCase();
  const shown = needle ? entries.filter(({ entry }) => entry.name.toLowerCase().includes(lower)) : entries;
  const hits = useContentSearch(needle);
  // Names as shown go into this device's search at once (renamed and deleted ones put right); words come with the walk.
  useEffect(() => {
    void syncNames(view);
  }, [view.owner, view.folder, view.rev]);
  const upload = (incoming: readonly { readonly file: File }[]) => uploadInto(view.folder, incoming);
  const dragging = useFileDrop(root, upload, { enabled: own });
  const title = atRoot ? t('files.vault.title') : view.manifest.name || t('files.vault.title');
  const emptyTitle = needle ? t('files.vault.noMatch') : t('files.vault.empty');

  return (
    <div ref={root} class="files-browser vault-browser">
      <header class="files-top vault-top">
        <Crumbs atRoot={atRoot} title={title} />
        <Tools view={view} title={title} empty={entries.length === 0} needle={needle} onNeedle={setNeedle} upload={upload} />
        <Notice />
        {own ? null : <p class="vault-owner">{t('files.vault.sharedBy', { name: view.owner })}</p>}
      </header>
      <DropHint shown={dragging.value} label={t('files.vault.dropHint')} />
      {needle ? <Hits hits={hits} /> : null}
      {shown.length === 0 ? (
        <EmptyState icon="lock" title={emptyTitle} body={own && !needle ? t('files.vault.emptyBody') : undefined} />
      ) : (
        <ul class="vault-list" role="list">
          {shown.map(({ id, entry }) => (
            <Row key={id} view={view} id={id} entry={entry} />
          ))}
        </ul>
      )}
      {atRoot ? <SharedWithMe /> : null}
    </div>
  );
}

/** A shared folder's row: its name opened once it scrolls into view (one folder read per rev). */
function SharedRowItem({ row }: Readonly<{ row: SharedRow }>) {
  const item = useRef<HTMLLIElement>(null);
  const [name, setName] = useState<string | null>(() => knownSharedName(row));
  useEffect(() => {
    const known = knownSharedName(row);
    setName(known);
    if (known !== null) return undefined;
    let live = true;
    const load = () => {
      sharedName(row).then(
        (found) => live && setName(found),
        () => live && setName(''),
      );
    };
    const node = item.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      load();
      return () => {
        live = false;
      };
    }
    const seen = new IntersectionObserver((changes) => {
      if (!changes.some((change) => change.isIntersecting)) return;
      seen.disconnect();
      load();
    });
    seen.observe(node);
    return () => {
      live = false;
      seen.disconnect();
    };
  }, [row.owner, row.folder, row.rev]);
  return (
    <li ref={item} class="vault-row">
      <a class="vault-row-main" href={urlOf(row.owner, row.folder)}>
        <span class="vault-row-icon"><Icon name="users" size={20} /></span>
        <span class="vault-row-name">{name === null ? <Spinner size="xs" /> : name || t('files.vault.title')}</span>
        <span class="vault-row-size">{t('files.vault.from', { name: row.owner })}</span>
      </a>
    </li>
  );
}

/** Folders other people shared with this person (GET /api/keys/vault-shared), newest first. */
function SharedWithMe() {
  const [rows, setRows] = useState<readonly SharedRow[]>([]);
  useEffect(() => {
    let live = true;
    listSharedWithMe().then(
      (found) => live && setRows(found),
      () => live && setRows([]),
    );
    return () => {
      live = false;
    };
  }, []);
  if (!rows.length) return null;
  return (
    <section class="vault-shared" aria-label={t('files.vault.sharedWithMe')}>
      <h2 class="vault-heading">{t('files.vault.sharedWithMe')}</h2>
      <ul class="vault-list" role="list">
        {rows.map((row) => (
          <SharedRowItem key={`${row.owner}/${row.folder}`} row={row} />
        ))}
      </ul>
    </section>
  );
}
