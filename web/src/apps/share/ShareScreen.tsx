// Share: the links you made ("Shared by me") and what others sent you
// ("Received"), each a list beside the open item.
//   /share?id=<share>          opens a share
//   /share?view=received       the Received list
//   /share?path=<path>         only the shares of that file or folder (Files links here)
// The old Files page's Share buttons land here with airdShareCreatePrefill in
// sessionStorage: the share dialog opens on those paths.
import { useEffect, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { useEngineStatus } from '@engine';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { Panes } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { readRaw, writeRaw } from '@lib/storage';
import { navigate, t } from '@shell';
import { sharesForPath } from './api';
import type { Shareable } from './CreateDialog';
import type { Share } from './model';
import { registerShareIcons } from './icons';
import { MineList } from './MineList';
import { ReceivedPane } from './ReceivedPane';
import { ShareDetail } from './ShareDetail';
import { loadReceivedAll, loadShares, mailState, newestShares, received, receivedError, shares, sharesError } from './store';

const TABS_ID = 'share-tabs';
export const PREFILL_KEY = 'airdShareCreatePrefill';
const PREFILL_MAX_AGE_MS = 10 * 60 * 1000;

type View = 'mine' | 'received';

/** Paths the old Files page left for the share dialog (at most ten minutes old), taken once. */
export function takePrefill(now = Date.now()): string[] {
  const raw = readRaw(PREFILL_KEY, 'session');
  if (!raw) return [];
  writeRaw(PREFILL_KEY, null, 'session');
  try {
    const parsed = JSON.parse(raw) as { paths?: unknown; created_at?: unknown };
    const paths = Array.isArray(parsed.paths) ? parsed.paths.filter((path): path is string => typeof path === 'string' && path !== '') : [];
    const at = typeof parsed.created_at === 'number' ? parsed.created_at : 0;
    if (at && now - at > PREFILL_MAX_AGE_MS) return [];
    return paths;
  } catch {
    return [];
  }
}

export function shareUrl(parts: { view?: View; id?: string | null; path?: string }): string {
  const query = new URLSearchParams();
  if (parts.view === 'received') query.set('view', 'received');
  if (parts.id) query.set('id', parts.id);
  if (parts.path) query.set('path', parts.path);
  const text = query.toString();
  return text ? `/share?${text}` : '/share';
}

export async function newShare(initial: readonly Shareable[] = []): Promise<void> {
  const { openCreateDialog } = await import('./CreateDialog');
  const made = await openCreateDialog(initial);
  if (made) navigate(shareUrl({ id: made.id }));
}

export default function ShareScreen({ query }: Readonly<RouteProps>) {
  registerShareIcons();
  const online = useEngineStatus().online;
  const view: View = query.view === 'received' ? 'received' : 'mine';
  const id = query.id ?? null;
  const path = query.path ?? '';

  useEffect(() => {
    void loadShares();
    const paths = takePrefill();
    if (paths.length) void newShare(paths.map((one) => ({ path: one, isDir: null })));
  }, []);
  useEffect(() => {
    if (view === 'received') void loadReceivedAll();
  }, [view]);
  useEffect(() => {
    if (!online) return;
    void loadShares(true);
    if (view === 'received') void loadReceivedAll(true);
  }, [online]);

  const mine = shares.value ? newestShares(shares.value.mine) : null;
  const got = received.value;
  const open = (next: string | null) => navigate(shareUrl({ view, id: next, path }));
  const detail = id ? <ShareDetail key={id} id={id} onClose={() => open(null)} /> : null;
  const empty = <EmptyState icon="link" title={t('share.detail.emptyTitle')} body={t('share.detail.emptyBody')} />;

  return (
    <section class="share-screen" aria-labelledby="share-title">
      <header class="share-header">
        <h1 id="share-title" class="share-title">
          {t('share.title')}
        </h1>
        <Tabs
          idBase={TABS_ID}
          label={t('share.views')}
          size="sm"
          items={[
            { id: 'mine', label: t('share.tab.mine'), icon: 'share', ...(mine ? { badge: mine.length } : {}) },
            { id: 'received', label: t('share.tab.received'), icon: 'receive', ...(got ? { badge: got.items.length } : {}) },
          ]}
          value={view}
          onChange={(next) => navigate(shareUrl({ view: next === 'received' ? 'received' : 'mine' }))}
        />
        <div class="share-header-actions">
          <Button variant="ghost" size="sm" icon="send" onClick={() => navigate('/p2p')}>
            {t('share.p2pLink')}
          </Button>
          <Button variant="primary" size="sm" icon="plus" onClick={() => newShare()}>
            {t('share.new')}
          </Button>
        </div>
      </header>
      {online ? null : (
        <p class="share-offline" role="status">
          <Icon name="wifi-off" size={16} />
          <span>{t('share.offline')}</span>
        </p>
      )}
      <TabPanel idBase={TABS_ID} id="mine" active={view === 'mine'} class="share-panel">
        <Panes class="share-panes" list={<MineArea mine={mine} selected={id} path={path} onOpen={open} view={view} />} detail={view === 'mine' ? detail : null} empty={empty} />
      </TabPanel>
      <TabPanel idBase={TABS_ID} id="received" active={view === 'received'} class="share-panel">
        <Panes class="share-panes" list={<ReceivedArea onManage={(shareId) => open(shareId)} />} detail={view === 'received' ? detail : null} empty={empty} />
      </TabPanel>
    </section>
  );
}

function Loading() {
  return (
    <div class="share-list-pane">
      <Skeleton lines={4} />
    </div>
  );
}

interface MineAreaProps {
  readonly mine: readonly Share[] | null;
  readonly selected: string | null;
  readonly path: string;
  readonly view: View;
  readonly onOpen: (id: string | null) => void;
}

/**
 * For /share?path=…: the ids of the shares that include the path by the rule
 * behind Files' "shared" marks (tag shares and file filters count). Undefined
 * while asking; null with no path, or when the server couldn't say.
 */
export function usePathMatches(path: string): ReadonlySet<string> | null | undefined {
  const [ids, setIds] = useState<ReadonlySet<string> | null | undefined>(undefined);
  useEffect(() => {
    if (!path) return;
    setIds(undefined);
    const stop = new AbortController();
    sharesForPath(path, stop.signal).then(
      (found) => {
        if (!stop.signal.aborted) setIds(new Set(found.map((share) => share.id)));
      },
      () => {
        if (!stop.signal.aborted) setIds(null);
      },
    );
    return () => stop.abort();
  }, [path]);
  return path ? ids : null;
}

function MineArea({ mine, selected, path, view, onOpen }: Readonly<MineAreaProps>) {
  const only = usePathMatches(path);
  if (mine && only === undefined) return <Loading />;
  if (mine) {
    return (
      <MineList
        shares={mine}
        selected={selected}
        onOpen={onOpen}
        onNew={() => void newShare()}
        path={path}
        only={only ?? null}
        onClearPath={() => navigate(shareUrl({ view, id: selected }))}
      />
    );
  }
  if (sharesError.value) return <ErrorState title={t('share.mine.failed')} onRetry={() => loadShares(true)} />;
  return <Loading />;
}

function ReceivedArea({ onManage }: Readonly<{ onManage: (shareId: string) => void }>) {
  const got = received.value;
  if (got) return <ReceivedPane items={got.items} truncated={got.truncated} mail={mailState.value} onManage={onManage} />;
  if (receivedError.value) return <ErrorState title={t('share.received.failed')} onRetry={() => loadReceivedAll(true)} />;
  return <Loading />;
}
