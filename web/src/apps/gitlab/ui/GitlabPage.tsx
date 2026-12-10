// The GitLab page for one folder: /gitlab?path=<folder>[&tab=…][&open=…][&mr=…].
// Moving between folders and tabs replaces the URL (Back leaves the page, as
// before); opening a file's comments or a merge request adds a history entry,
// so Back on a phone returns to the list.
import { useCallback, useEffect, useId, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { openDialog } from '@kit/dialog';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { toast } from '@kit/toast';
import { navigate, registerBusy, t } from '@shell';
import { DEFAULT_HOST, refreshTickets as refreshTicketsNow } from '../data/api';
import { readFolder } from '../data/folder';
import { isGitlabError } from '../data/http';
import { baseName, cleanPath, gitlabHref, mrOf, openOf, parentPath, tabOf, type Place, type Tab } from '../data/paths';
import { BindingDialog, type BindingOutcome } from './BindingDialog';
import { BoardTab } from './BoardTab';
import { anyDraft } from './drafts';
import { errorReason } from './errors';
import { FilesTab } from './FilesTab';
import { useNow } from './hooks';
import { bumpGeneration, useFolder, type FolderModel, type GoOptions, type PageActions } from './model';
import { MrsTab } from './MrsTab';
import { OverviewTab } from './OverviewTab';
import { forget } from './resource';
import { Header, StatusStrip } from './Strip';
import { TokenDialog, type TokenOutcome } from './TokenDialog';

function StatusProblem({ error, onRetry, isAdmin }: Readonly<{ error: unknown; onRetry: () => unknown; isAdmin: boolean }>) {
  if (isGitlabError(error, 'disabled')) {
    return <EmptyState icon="ban" title={t('gitlab.off.title')} body={isAdmin ? t('gitlab.off.adminBody') : t('gitlab.off.body')} />;
  }
  if (isGitlabError(error, 'session') || isGitlabError(error, 'signed_out')) {
    return (
      <ErrorState
        title={t('gitlab.error.sessionTitle')}
        body={errorReason(error)}
        onRetry={() => {
          globalThis.location.reload();
        }}
      />
    );
  }
  return <ErrorState title={t('gitlab.status.failed')} body={errorReason(error)} onRetry={onRetry} />;
}

/**
 * /gitlab?path=Work/report.pdf names a file, not a folder: show its folder
 * with the file's comments open. A folder that is really gone says so.
 */
function useFileDeepLink(model: FolderModel, go: PageActions['go']): void {
  const missing = model.path !== '' && model.entries.status === 'error' && isEngineError(model.entries.error, 'not_found');
  useEffect(() => {
    if (!missing) return;
    const controller = new AbortController();
    const name = baseName(model.path);
    const parent = parentPath(model.path);
    readFolder(parent, controller.signal).then(
      (entries) => {
        if (entries.some((entry) => entry.name === name && !entry.isDir)) go({ path: parent, tab: 'files', open: name, mr: null });
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [missing, model.path]);
}

export interface GitlabPageProps {
  readonly query: RouteProps['query'];
  readonly isAdmin: boolean;
}

export function GitlabPage({ query, isAdmin }: GitlabPageProps) {
  const path = cleanPath(query['path']);
  const tab = tabOf(query['tab']);
  const open = openOf(query['open']);
  const mr = mrOf(query['mr']);
  const [refreshing, setRefreshing] = useState(false);
  const model = useFolder(path);
  const now = useNow();
  const idBase = useId();

  const href = useCallback((next: Partial<Place>) => gitlabHref({ path, tab, open, mr, ...next }), [path, tab, open, mr]);
  const go = useCallback((next: Partial<Place>, options: GoOptions = {}) => navigate(href(next), { replace: !options.push }), [href]);

  // The URL as the page reads it: a cleaned path, a known tab.
  useEffect(() => {
    const given = query['path'] ?? '';
    if (given !== path || (query['tab'] !== undefined && query['tab'] !== tab)) go({});
  }, [query['path'], query['tab']]);

  useFileDeepLink(model, go);

  // Unsent comments would be lost: the shell waits with reloading by itself.
  useEffect(() => registerBusy(anyDraft), []);

  const folderName = (folder: string) => folder || t('gitlab.folder.home');

  const openLink = async () => {
    const outcome = await openDialog<BindingOutcome>((slot) => (
      <BindingDialog slot={slot} path={path} binding={model.binding} folderName={folderName} onGoTo={(folder) => go({ path: folder, open: null, mr: null })} />
    ));
    if (!outcome) return;
    // Folders inside follow this one's link: what they were told is out of date.
    forget('status|');
    await model.status.reload();
    toast({
      message: outcome.kind === 'saved' ? t('gitlab.link.saved', { folder: folderName(path) }) : t('gitlab.link.removed', { folder: folderName(path) }),
      tone: 'success',
    });
  };

  const openToken = async () => {
    const outcome = await openDialog<TokenOutcome>((slot) => (
      <TokenDialog slot={slot} path={path} host={model.binding?.host ?? DEFAULT_HOST} configured={model.tokenReady} />
    ));
    if (!outcome) return;
    // Every folder's status says whether there is a token.
    forget('status|');
    // The status is read again in place, so nothing open below it (an unsent
    // comment) goes away meanwhile. Answers made with the old token are read
    // again under a new generation: after a new token at once (the server
    // has it), after removing it once the status says there is none (so
    // nothing asks GitLab without one).
    if (outcome === 'saved') {
      bumpGeneration('token');
      await model.status.reload();
    } else {
      await model.status.reload();
      bumpGeneration('token');
    }
    toast({ message: outcome === 'saved' ? t('gitlab.token.saved') : t('gitlab.token.removed'), tone: 'success' });
  };

  const refreshTickets = async () => {
    setRefreshing(true);
    try {
      const done = await refreshTicketsNow(path);
      bumpGeneration('tickets');
      toast({ message: t('gitlab.tickets.refreshed', { count: done.issueCount }), tone: 'success' });
    } catch (error) {
      toast({ message: t('gitlab.tickets.refreshFailed', { reason: errorReason(error) }), tone: 'error' });
      throw error;
    } finally {
      setRefreshing(false);
    }
  };

  const actions: PageActions = {
    go,
    href,
    openLink,
    openToken,
    refreshTickets,
    countsChanged: () => {
      void model.counts.reload();
    },
    folderName,
  };

  const tabs: { id: Tab; label: string; icon: string }[] = [
    { id: 'overview', label: t('gitlab.tab.overview'), icon: 'layout-dashboard' },
    { id: 'files', label: t('gitlab.tab.files'), icon: 'message-square' },
    { id: 'mrs', label: t('gitlab.tab.mrs'), icon: 'git-pull-request' },
    { id: 'board', label: t('gitlab.tab.board'), icon: 'kanban' },
  ];

  let body;
  if (model.status.data === undefined && model.status.status !== 'error') {
    body = (
      <div class="gitlab-loading" role="status" aria-label={t('gitlab.status.loading')}>
        <Skeleton lines={4} />
      </div>
    );
  } else if (model.status.data === undefined) {
    body = <StatusProblem error={model.status.error} onRetry={model.status.reload} isAdmin={isAdmin} />;
  } else {
    body = (
      <>
        <StatusStrip model={model} actions={actions} refreshing={refreshing} now={now} tab={tab} />
        <Tabs idBase={idBase} items={tabs} value={tab} onChange={(id) => go({ tab: tabOf(id), open: null, mr: null })} label={t('gitlab.tabs')} class="gitlab-tabs" />
        <TabPanel idBase={idBase} id="overview" active={tab === 'overview'} class="gitlab-panel">
          <OverviewTab model={model} actions={actions} now={now} />
        </TabPanel>
        <TabPanel idBase={idBase} id="files" active={tab === 'files'} class="gitlab-panel gitlab-panel-fill">
          <FilesTab model={model} actions={actions} open={open} now={now} />
        </TabPanel>
        <TabPanel idBase={idBase} id="mrs" active={tab === 'mrs'} class="gitlab-panel gitlab-panel-fill">
          <MrsTab model={model} actions={actions} mr={mr} now={now} />
        </TabPanel>
        <TabPanel idBase={idBase} id="board" active={tab === 'board'} class="gitlab-panel">
          <BoardTab model={model} actions={actions} now={now} />
        </TabPanel>
      </>
    );
  }

  return (
    <div class="gitlab-screen">
      <Header model={model} actions={actions} tab={tab} />
      {body}
    </div>
  );
}

/** For the plugin-off case before the page can ask the server anything. */
export function GitlabOff({ isAdmin }: Readonly<{ isAdmin: boolean }>) {
  return (
    <div class="gitlab-screen">
      <EmptyState
        icon="ban"
        title={t('gitlab.off.title')}
        body={isAdmin ? t('gitlab.off.adminBody') : t('gitlab.off.body')}
        action={
          isAdmin ? (
            <Button variant="secondary" icon="settings" onClick={() => navigate('/admin/plugins')}>
              {t('gitlab.off.admin')}
            </Button>
          ) : null
        }
      />
    </div>
  );
}
