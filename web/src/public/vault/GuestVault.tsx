// /v/<shareId>#…: files someone shared from their Encrypted storage, unlocked
// in this browser with the key in the link (link.ts). The server only serves
// ciphertext; it never sees the key, the names or the contents.
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, Spinner } from '@kit/states';
import { fileIcon, formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { endedBy, listing, type Ended } from './api';
import { CryptError, type CipherObject } from './crypt';
import { previewKind } from './kinds';
import { LinkError, openNote, parseFragment, unlockWithPassword, type LinkParts } from './link';
import { openFolder, type GuestFolder, type GuestItem } from './model';
import { Preview } from './Preview';
import { readBlob, saveObject } from './save';

type Trouble = Ended | 'incomplete' | 'stale';
type State =
  | { readonly status: 'loading' }
  | { readonly status: 'password'; readonly parts: LinkParts; readonly wrong: boolean }
  | { readonly status: 'trouble'; readonly why: Trouble }
  | { readonly status: 'ready'; readonly folder: GuestFolder };

/** The link's share id: the page's data-share, else the /v/<id> path. */
export function shareIdOf(root: HTMLElement | null, pathname: string): string {
  const id = root?.dataset['share'] ?? /^\/v\/([A-Za-z0-9_-]{22})\/?$/.exec(pathname)?.[1] ?? '';
  return /^[A-Za-z0-9_-]{22}$/.test(id) ? id : '';
}

async function unlock(shareId: string, key: Uint8Array, parts: LinkParts): Promise<State> {
  const [note, listed] = await Promise.all([
    openNote(key, shareId, parts.note).catch((error: unknown) => error as Error),
    listing(shareId).catch((error: unknown) => ({ ended: endedBy(error) })),
  ]);
  if ('ended' in listed) return { status: 'trouble', why: listed.ended };
  if (note instanceof Error) return { status: 'trouble', why: 'incomplete' };
  try {
    return { status: 'ready', folder: await openFolder(shareId, key, note, listed) };
  } catch (error) {
    // The folder was locked again with a new key (the sender removed someone).
    return { status: 'trouble', why: error instanceof CryptError ? 'stale' : 'failed' };
  }
}

const TROUBLE_ICON: Readonly<Record<Trouble, string>> = {
  incomplete: 'link',
  stale: 'lock',
  expired: 'clock',
  revoked: 'ban',
  missing: 'circle-alert',
  busy: 'clock',
  failed: 'cloud-off',
};

function TroubleView({ why, onRetry }: Readonly<{ why: Trouble; onRetry: () => void }>) {
  return (
    <div class="mx-auto my-10 flex max-w-md flex-col items-center gap-3 rounded-box border border-base-300 p-8 text-center">
      <Icon name={TROUBLE_ICON[why]} size={32} />
      <h1 class="text-xl font-semibold">{t(`public-vault.trouble.${why}.title`)}</h1>
      <p class="text-fg-muted">{t(`public-vault.trouble.${why}.body`)}</p>
      {why === 'failed' || why === 'busy' ? (
        <Button variant="secondary" icon="refresh" onClick={onRetry}>
          {t('public-vault.retry')}
        </Button>
      ) : null}
    </div>
  );
}

function PasswordView({ wrong, onSubmit }: Readonly<{ wrong: boolean; onSubmit: (password: string) => Promise<void> }>) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: Event) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    // Let the busy state paint before the hash takes the thread.
    await new Promise((resolve) => setTimeout(resolve, 30));
    try {
      await onSubmit(password);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="mx-auto my-10 flex max-w-md flex-col gap-4 rounded-box border border-base-300 p-8" onSubmit={(event) => void submit(event)}>
      <div class="flex flex-col items-center gap-2 text-center">
        <Icon name="lock" size={32} />
        <h1 class="text-xl font-semibold">{t('public-vault.password.title')}</h1>
        <p class="text-fg-muted">{t('public-vault.password.body')}</p>
      </div>
      <TextField
        label={t('public-vault.password.label')}
        type="password"
        value={password}
        onValue={setPassword}
        autoFocus
        error={wrong && !busy ? t('public-vault.password.wrong') : null}
        disabled={busy}
      />
      <Button type="submit" variant="primary" icon="lock-open" busy={busy} disabled={!password}>
        {busy ? t('public-vault.password.working') : t('public-vault.password.open')}
      </Button>
    </form>
  );
}

/** A small decrypted picture for the row, at most four decrypting at once. */
let thumbsRunning = 0;
const thumbQueue: (() => void)[] = [];
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (thumbsRunning >= 4) await new Promise<void>((resolve) => thumbQueue.push(resolve));
  thumbsRunning += 1;
  try {
    return await work();
  } finally {
    thumbsRunning -= 1;
    thumbQueue.shift()?.();
  }
}

function Thumb({ item }: Readonly<{ item: GuestItem }>) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const thumb: CipherObject | null = item.thumb;
    if (!thumb) return undefined;
    let live = true;
    let made: string | null = null;
    void inTurn(() => readBlob(thumb, 'image/webp', undefined, 2 * 1024 * 1024))
      .then((blob) => {
        if (!live) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [item]);
  return (
    <span class="grid size-10 shrink-0 place-items-center overflow-hidden rounded-field bg-base-200" aria-hidden="true">
      {url ? <img class="size-full object-cover" src={url} alt="" /> : <Icon name={fileIcon(item.type, item.name)} size={20} />}
    </span>
  );
}

function percentOf(done: number, total: number): number {
  return total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100;
}

function Row({ item, onOpen }: Readonly<{ item: GuestItem; onOpen: (item: GuestItem) => void }>) {
  const [progress, setProgress] = useState<number | null>(null);
  const object = item.object;
  const save = async () => {
    if (!object) return;
    setProgress(0);
    try {
      await saveObject(object, item.name, (done, total) => setProgress(percentOf(done, total)));
    } finally {
      setProgress(null);
    }
  };
  const canOpen = Boolean(object && previewKind(item.name, item.type));
  return (
    <li class={`flex items-center gap-2 rounded-box px-2 py-1 ${object ? '' : 'opacity-60'}`}>
      <button
        type="button"
        class="flex min-w-0 flex-1 items-center gap-3 rounded-field p-2 text-start transition-colors hover:bg-base-200 focus-visible:bg-base-200 focus-visible:outline-2 focus-visible:outline-primary active:bg-base-300 disabled:cursor-default disabled:hover:bg-transparent"
        disabled={!object}
        aria-label={t('public-vault.list.open', { name: item.name })}
        onClick={() => onOpen(item)}
      >
        <Thumb item={item} />
        <span class="flex min-w-0 flex-col">
          <span class="truncate font-medium">{item.name}</span>
          <span class="text-sm text-fg-muted">
            {object ? formatSize(item.size) : t('public-vault.list.gone')}
            {object && !canOpen ? ` · ${t('public-vault.list.downloadOnly')}` : ''}
          </span>
        </span>
      </button>
      {progress !== null ? (
        <span class="text-sm tabular-nums text-fg-muted" role="status">
          {t('public-vault.list.decrypting', { percent: progress })}
        </span>
      ) : null}
      {object ? (
        <Button variant="ghost" icon="download" square aria-label={t('public-vault.list.download', { name: item.name })} title={t('public-vault.list.download', { name: item.name })} onClick={save} />
      ) : null}
    </li>
  );
}

function FolderView({ folder }: Readonly<{ folder: GuestFolder }>) {
  const [opened, setOpened] = useState<{ item: GuestItem; open: boolean } | null>(null);
  const [allDone, setAllDone] = useState<string | null>(null);
  const ready = folder.items.filter((item) => item.object);
  const total = ready.reduce((sum, item) => sum + item.size, 0);
  const name = folder.name || t('public-vault.untitled');
  useEffect(() => {
    document.title = t('public-vault.docTitle', { name });
  }, [name]);
  const downloadAll = async () => {
    for (const [index, item] of ready.entries()) {
      setAllDone(t('public-vault.list.downloadingAll', { index: index + 1, count: ready.length }));
      // One by one: each is its own download.
      if (item.object) await saveObject(item.object, item.name);
    }
    setAllDone(null);
  };
  return (
    <article class="flex flex-col gap-4" aria-labelledby="vault-guest-title">
      <header class="flex flex-wrap items-start gap-3">
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <h1 id="vault-guest-title" class="text-2xl font-semibold break-words">
            {name}
          </h1>
          <p class="text-sm text-fg-muted">{t('public-vault.list.count', { count: ready.length, size: formatSize(total) })}</p>
        </div>
        {ready.length > 1 ? (
          <Button variant="primary" icon="download" onClick={downloadAll} onError={() => setAllDone(null)}>
            {allDone ?? t('public-vault.list.downloadAll')}
          </Button>
        ) : null}
      </header>
      {folder.items.length ? (
        <ul class="flex flex-col divide-y divide-base-300 rounded-box border border-base-300">
          {folder.items.map((item) => (
            <Row key={item.id} item={item} onOpen={(next) => setOpened({ item: next, open: true })} />
          ))}
        </ul>
      ) : (
        <EmptyState icon="folder" title={t('public-vault.list.emptyTitle')} body={t('public-vault.list.emptyBody')} />
      )}
      {folder.folders ? <p class="text-sm text-fg-muted">{t('public-vault.list.folders', { count: folder.folders })}</p> : null}
      {opened ? (
        <Preview item={opened.item} open={opened.open} onClose={() => setOpened({ ...opened, open: false })} onClosed={() => setOpened(null)} />
      ) : null}
    </article>
  );
}

export function GuestVault({ shareId, hash }: Readonly<{ shareId: string; hash: string }>) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const parts = useRef<LinkParts | null>(null);

  const start = async () => {
    setState({ status: 'loading' });
    if (!shareId) {
      setState({ status: 'trouble', why: 'missing' });
      return;
    }
    try {
      parts.current = parseFragment(hash);
    } catch {
      setState({ status: 'trouble', why: 'incomplete' });
      return;
    }
    const found = parts.current;
    if (found.key) setState(await unlock(shareId, found.key, found));
    else setState({ status: 'password', parts: found, wrong: false });
  };
  useEffect(() => {
    void start();
  }, [shareId, hash]);

  const tryPassword = async (password: string) => {
    const found = parts.current;
    if (!found?.lock) return;
    let key: Uint8Array;
    try {
      key = await unlockWithPassword(found.lock, password, shareId);
    } catch (error) {
      if (error instanceof LinkError && error.problem === 'password') setState({ status: 'password', parts: found, wrong: true });
      else setState({ status: 'trouble', why: 'incomplete' });
      return;
    }
    setState(await unlock(shareId, key, found));
  };

  let body;
  switch (state.status) {
    case 'loading':
      body = (
        <div class="grid place-items-center py-16">
          <Spinner label={t('public-vault.loading')} />
        </div>
      );
      break;
    case 'password':
      body = <PasswordView wrong={state.wrong} onSubmit={tryPassword} />;
      break;
    case 'trouble':
      body = <TroubleView why={state.why} onRetry={() => void start()} />;
      break;
    default:
      body = <FolderView folder={state.folder} />;
  }
  return (
    <div class="flex min-h-dvh flex-col">
      <header class="flex items-center gap-3 border-b border-base-300 px-4 py-3">
        <a class="text-lg font-bold tracking-wide" href="/">
          {t('public-vault.brand')}
        </a>
      </header>
      <main class="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pt-5 pb-12">
        <p class="flex items-start gap-2 rounded-box bg-base-200 px-3 py-2 text-sm">
          <Icon name="lock" size={16} />
          <span>{t('public-vault.secure')}</span>
        </p>
        {body}
      </main>
    </div>
  );
}
