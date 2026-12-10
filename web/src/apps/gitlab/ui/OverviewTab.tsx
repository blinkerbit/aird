// The first tab: who you are on GitLab, how many issues and merge requests
// are open, the newest tickets, the merge requests, who is busy on the board,
// and the tickets that mention files in this folder (the old Files page's
// "Related GitLab tickets" panel moved here).
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { NAMES_LIMIT, readDashboard, type Dashboard, type MergeRequest } from '../data/api';
import { isTokenProblem } from '../data/http';
import { Block, IssueRow, NeedsSetup, PlaceLink, When } from './bits';
import { errorReason } from './errors';
import type { FolderModel, PageActions } from './model';
import { mergeStatusOf } from './MrsTab';
import { retryOf, useResource } from './resource';

const RECENT_ISSUES = 8;
const RECENT_MRS = 6;

export interface OverviewProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  readonly now: number;
}

function Stat({ label, value, icon }: Readonly<{ label: string; value: string; icon: string }>) {
  return (
    <div class="gitlab-stat">
      <dt class="gitlab-stat-label">
        <Icon name={icon} size={16} />
        <span>{label}</span>
      </dt>
      <dd class="gitlab-stat-value">{value}</dd>
    </div>
  );
}

/** Entries of this folder that open GitLab issues mention. */
function FilesTickets({ model, actions }: Readonly<{ model: FolderModel; actions: PageActions }>) {
  const issues = model.issues;
  const entries = model.entries.data ?? [];
  const byName = issues.data?.byName ?? {};
  const rows = entries.filter((entry) => (byName[entry.name]?.length ?? 0) > 0);
  let body;
  if (issues.data === undefined && issues.status === 'error') {
    body = (
      <div class="gitlab-inline-error" role="alert">
        <Icon name="circle-alert" size={16} />
        <span>{t('gitlab.overview.filesTicketsFailed', { reason: errorReason(issues.error) })}</span>
        <Button size="xs" variant="ghost" icon="refresh" onClick={retryOf(issues)}>
          {t('core.action.retry')}
        </Button>
      </div>
    );
  } else if (issues.data === undefined) {
    body = <Skeleton lines={2} />;
  } else if (rows.length === 0) {
    body = <p class="gitlab-quiet">{t('gitlab.overview.filesTicketsNone')}</p>;
  } else {
    body = (
      <ul class="gitlab-file-tickets">
        {rows.map((entry) => (
          <li key={entry.name}>
            <PlaceLink
              class="gitlab-file-ticket-name"
              href={actions.href({ tab: 'files', open: entry.name, mr: null })}
              onGo={() => actions.go({ tab: 'files', open: entry.name, mr: null }, { push: true })}
            >
              <Icon name={entry.isDir ? 'folder' : 'file'} size={16} />
              <span>{entry.name}</span>
            </PlaceLink>
            <ul class="gitlab-issues">
              {(byName[entry.name] ?? []).map((issue) => (
                <IssueRow key={issue.iid} issue={issue} />
              ))}
            </ul>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <Block title={t('gitlab.overview.filesTickets')} class="gitlab-block-wide">
      {body}
      {model.capped ? <p class="gitlab-footnote">{t('gitlab.files.capped', { count: NAMES_LIMIT })}</p> : null}
    </Block>
  );
}

function MrLine({ mr, actions, now }: Readonly<{ mr: MergeRequest; actions: PageActions; now: number }>) {
  const status = mergeStatusOf(mr);
  return (
    <li>
      <PlaceLink class="gitlab-line" href={actions.href({ tab: 'mrs', mr: mr.iid, open: null })} onGo={() => actions.go({ tab: 'mrs', mr: mr.iid, open: null }, { push: true })}>
        <Icon name="git-pull-request" size={16} class="gitlab-line-icon" />
        <span class="gitlab-line-main">
          <span class="gitlab-ref">!{mr.iid}</span> {mr.title || t('gitlab.mrs.untitled')}
        </span>
        <span class="gitlab-line-meta">{status ? status.words : <When iso={mr.updatedAt} now={now} />}</span>
      </PlaceLink>
    </li>
  );
}

function RecentIssues({ data, model, actions, now }: Readonly<{ data: Dashboard; model: FolderModel; actions: PageActions; now: number }>) {
  const issues = data.openIssues.slice(0, RECENT_ISSUES);
  const readAt = data.cache?.refreshedAt ?? null;
  return (
    <Block
      title={t('gitlab.overview.recentIssues')}
      actions={
        readAt ? (
          <span class="gitlab-quiet">
            {t('gitlab.overview.readAt')} <When iso={readAt} now={now} />
          </span>
        ) : null
      }
    >
      {issues.length ? (
        <ul class="gitlab-issues">
          {issues.map((issue) => (
            <IssueRow key={issue.iid} issue={issue} />
          ))}
        </ul>
      ) : (
        <div class="gitlab-quiet-block">
          <p class="gitlab-quiet">{readAt ? t('gitlab.overview.noIssues') : t('gitlab.overview.notRead')}</p>
          {model.ready ? (
            <Button size="sm" icon="refresh" onClick={actions.refreshTickets}>
              {t('gitlab.tickets.refresh')}
            </Button>
          ) : null}
        </div>
      )}
    </Block>
  );
}

function RecentMrs({ data, model, actions, now }: Readonly<{ data: Dashboard; model: FolderModel; actions: PageActions; now: number }>) {
  const mrs = data.mergeRequests.slice(0, RECENT_MRS);
  const all = { tab: 'mrs', mr: null, open: null } as const;
  return (
    <Block
      title={t('gitlab.overview.mergeRequests')}
      actions={
        data.openMrCount > mrs.length && model.ready ? (
          <PlaceLink class="link text-sm" href={actions.href(all)} onGo={() => actions.go(all)}>
            {t('gitlab.overview.allMrs', { count: data.openMrCount })}
          </PlaceLink>
        ) : null
      }
    >
      {mrs.length ? (
        <ul class="gitlab-lines">
          {mrs.map((mr) => (
            <MrLine key={mr.iid} mr={mr} actions={actions} now={now} />
          ))}
        </ul>
      ) : (
        <p class="gitlab-quiet">{t('gitlab.overview.noMrs')}</p>
      )}
    </Block>
  );
}

function People({ data }: Readonly<{ data: Dashboard }>) {
  if (!data.activeUsers.length) return null;
  return (
    <Block title={t('gitlab.overview.people')}>
      <ul class="gitlab-people">
        {data.activeUsers.map((person) => (
          <li key={person.username || person.name} class="gitlab-person" title={person.username ? `@${person.username}` : undefined}>
            <span class="gitlab-initial" aria-hidden="true">
              {(person.name || person.username).slice(0, 1).toUpperCase()}
            </span>
            <span>{person.name || person.username}</span>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function AdminBoardNote({ label, model, actions }: Readonly<{ label: string; model: FolderModel; actions: PageActions }>) {
  return (
    <div class="gitlab-note" role="note">
      <Icon name="info" size={16} />
      <p class="min-w-0 flex-1">{t('gitlab.overview.adminBoard', { label })}</p>
      {model.canWrite ? (
        <Button
          size="xs"
          variant="soft"
          icon="link"
          onClick={() => {
            void actions.openLink();
          }}
        >
          {t('gitlab.link.open')}
        </Button>
      ) : null}
    </div>
  );
}

function DashboardView({ data, model, actions, now }: Readonly<{ data: Dashboard; model: FolderModel; actions: PageActions; now: number }>) {
  const adminBoard = model.linked ? null : (data.boards[0] ?? null);
  return (
    <div class="gitlab-overview">
      {adminBoard ? <AdminBoardNote label={adminBoard.label || adminBoard.issuesProject} model={model} actions={actions} /> : null}
      <dl class="gitlab-stats">
        <Stat icon="user" label={t('gitlab.overview.signedIn')} value={data.user ? `@${data.user.username}` : '—'} />
        <Stat icon="circle-dot" label={t('gitlab.overview.openIssues')} value={String(data.openIssueCount)} />
        <Stat icon="git-pull-request" label={t('gitlab.overview.openMrs')} value={String(data.openMrCount)} />
        <Stat icon="users" label={t('gitlab.overview.people')} value={String(data.activeUsers.length)} />
      </dl>
      <div class="gitlab-overview-grid">
        {model.linked ? <FilesTickets model={model} actions={actions} /> : null}
        <RecentIssues data={data} model={model} actions={actions} now={now} />
        <RecentMrs data={data} model={model} actions={actions} now={now} />
        <People data={data} />
      </div>
    </div>
  );
}

export function OverviewTab({ model, actions, now }: OverviewProps) {
  // Without a link the server may still show the admin's first board; without a token there is nothing to show.
  const wanted = model.tokenReady;
  const dash = useResource(wanted ? `dash|${model.ticketsKey}` : null, (signal) => readDashboard(model.path, signal), { freshMs: 120_000 });
  const setup = (linked: boolean) => (
    <div class="gitlab-overview">
      <NeedsSetup what={t('gitlab.overview.what')} linked={linked} canWrite={model.canWrite} onLink={actions.openLink} onToken={actions.openToken} />
      {linked ? null : <Explainer />}
    </div>
  );
  if (!model.tokenReady) return setup(model.linked);
  if (dash.data === undefined && dash.status !== 'error') {
    return (
      <div class="gitlab-overview" role="status" aria-label={t('gitlab.overview.loading')}>
        <Skeleton lines={5} />
      </div>
    );
  }
  if (dash.data === undefined) {
    if (!model.linked) return setup(false);
    if (isTokenProblem(dash.error)) {
      return (
        <div class="gitlab-overview">
          <ErrorState title={t('gitlab.error.tokenTitle')} body={errorReason(dash.error)} />
          <div class="flex justify-center">
            <Button
              variant="primary"
              icon="key-round"
              onClick={() => {
                void actions.openToken();
              }}
            >
              {t('gitlab.token.change')}
            </Button>
          </div>
        </div>
      );
    }
    return <ErrorState title={t('gitlab.overview.failed')} body={errorReason(dash.error)} onRetry={dash.reload} />;
  }
  if (!model.linked && dash.data.boards.length === 0) return setup(false);
  return <DashboardView data={dash.data} model={model} actions={actions} now={now} />;
}

/** What linking a folder gives, for people who haven't yet. */
function Explainer() {
  const points = [
    { icon: 'circle-dot', text: t('gitlab.explain.tickets') },
    { icon: 'message-square', text: t('gitlab.explain.comments') },
    { icon: 'git-pull-request', text: t('gitlab.explain.mrs') },
    { icon: 'kanban', text: t('gitlab.explain.board') },
  ];
  return (
    <ul class="gitlab-explain">
      {points.map((point) => (
        <li key={point.icon}>
          <Icon name={point.icon} size={18} />
          <span>{point.text}</span>
        </li>
      ))}
    </ul>
  );
}
