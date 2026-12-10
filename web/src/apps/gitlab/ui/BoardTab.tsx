// The issues project's board: who has room in the next ten working days, and
// the lanes with their cards (days in the lane, and a flag on cards nobody has
// commented on for three days). The server asks GitLab about every open
// issue one after another, so loading says it may take a while.
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { ErrorState } from '@kit/states';
import { formatLocale } from '@lib/time';
import { t } from '@shell';
import { readBoard, type Board, type BoardIssue, type Busyness } from '../data/api';
import { isStale, lanesOf, loadShare, type Lane } from '../data/board';
import { oneDecimal, projectUrl } from '../data/format';
import { Block, NeedsSetup, OutLink, SlowLoading } from './bits';
import { errorReason } from './errors';
import type { FolderModel, PageActions } from './model';
import { retryOf, useResource } from './resource';

function BusyRow({ username, allocated, capacity, free, locale }: Readonly<{ username: string; allocated: number; capacity: number; free: number; locale: string }>) {
  const share = loadShare(allocated, capacity);
  const over = share > 1;
  const percent = Math.round(Math.min(share, 1) * 100);
  return (
    <li class="gitlab-busy">
      <span class="gitlab-busy-name">{username}</span>
      <span
        class="gitlab-busy-bar"
        role="meter"
        aria-label={t('gitlab.board.loadOf', { name: username })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        data-tone={over ? 'error' : undefined}
      >
        <span class="gitlab-busy-fill" style={{ width: `${percent}%` }} />
      </span>
      <span class="gitlab-busy-text">
        {over
          ? t('gitlab.board.over', { hours: oneDecimal(allocated, locale), capacity: oneDecimal(capacity, locale), extra: oneDecimal(allocated - capacity, locale) })
          : t('gitlab.board.load', { hours: oneDecimal(allocated, locale), capacity: oneDecimal(capacity, locale), free: oneDecimal(free, locale) })}
      </span>
    </li>
  );
}

function BusynessView({ busyness }: Readonly<{ busyness: Busyness }>) {
  const locale = formatLocale();
  return (
    <Block title={t('gitlab.board.busyness')}>
      <p class="gitlab-quiet">{t('gitlab.board.window', { days: busyness.windowDays, hours: oneDecimal(busyness.hoursPerDay, locale) })}</p>
      {busyness.users.length ? (
        <ul class="gitlab-busy-list">
          {busyness.users.map((load) => (
            <BusyRow key={load.username} username={load.username} allocated={load.allocatedHours} capacity={load.capacityHours} free={load.freeHours} locale={locale} />
          ))}
        </ul>
      ) : (
        <p class="gitlab-quiet">{t('gitlab.board.nobodyBusy')}</p>
      )}
    </Block>
  );
}

function Card({ issue }: Readonly<{ issue: BoardIssue }>) {
  const locale = formatLocale();
  const stale = isStale(issue);
  return (
    <li class="gitlab-card" data-stale={stale ? '' : undefined}>
      <OutLink href={issue.webUrl} class="gitlab-card-title">
        <span class="gitlab-ref">#{issue.iid}</span> {issue.title || t('gitlab.issue.untitled')}
      </OutLink>
      {issue.labels.length ? (
        <span class="gitlab-chips">
          {issue.labels.map((label) => (
            <Chip key={label} size="sm" label={label} />
          ))}
        </span>
      ) : null}
      <span class="gitlab-card-meta">
        {issue.assignees.length ? (
          <span>
            <Icon name="user" size={12} /> {issue.assignees.map((person) => person.name || person.username).join(', ')}
          </span>
        ) : null}
        {issue.daysInLane === null ? null : <span>{t('gitlab.board.inLane', { days: oneDecimal(issue.daysInLane, locale) })}</span>}
        {issue.daysSinceComment === null ? null : (
          <span class={stale ? 'gitlab-card-stale' : undefined}>
            {stale ? <Icon name="clock" size={12} /> : null} {t('gitlab.board.lastComment', { days: oneDecimal(issue.daysSinceComment, locale) })}
          </span>
        )}
      </span>
    </li>
  );
}

function laneTitle(lane: Lane): string {
  if (lane.kind === 'open') return t('gitlab.board.open');
  if (lane.kind === 'assignee') return t('gitlab.board.assignee', { name: lane.name });
  if (lane.kind === 'milestone') return t('gitlab.board.milestone', { name: lane.name });
  return lane.name || t('gitlab.board.otherList');
}

function LaneView({ lane }: Readonly<{ lane: Lane }>) {
  const title = laneTitle(lane);
  return (
    <section class="gitlab-lane" aria-label={title}>
      <header class="gitlab-lane-header">
        <h3 class="gitlab-lane-title">{title}</h3>
        {lane.unfilled ? null : <span class="gitlab-lane-count">{lane.issues.length}</span>}
      </header>
      {lane.unfilled ? <p class="gitlab-quiet">{t('gitlab.board.unfilled')}</p> : null}
      {!lane.unfilled && lane.issues.length === 0 ? <p class="gitlab-quiet">{t('gitlab.board.emptyLane')}</p> : null}
      {lane.issues.length ? (
        <ul class="gitlab-cards">
          {lane.issues.map((issue) => (
            <Card key={issue.iid} issue={issue} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function BoardView({ board, model, onReload, refreshing }: Readonly<{ board: Board; model: FolderModel; onReload: () => Promise<void>; refreshing: boolean }>) {
  const binding = model.binding;
  const project = binding ? projectUrl(binding.host, binding.issuesProject) : null;
  const url = board.webUrl || (project && board.id !== null ? `${project}/-/boards/${board.id}` : '');
  const lanes = lanesOf(board);
  const stale = board.issues.filter(isStale).length;
  return (
    <div class="gitlab-board">
      <div class="gitlab-board-head">
        <h2 class="gitlab-block-title">{board.name || t('gitlab.board.untitled')}</h2>
        <span class="gitlab-quiet">{t('gitlab.board.summary', { count: board.issues.length })}</span>
        {stale ? <Chip size="sm" color="amber" icon="clock" label={t('gitlab.board.staleCount', { count: stale })} /> : null}
        <span class="gitlab-board-actions">
          {url ? (
            <OutLink href={url} class="btn btn-ghost btn-sm kit-btn">
              <Icon name="external-link" size={16} />
              <span>{t('gitlab.openOnGitlab')}</span>
            </OutLink>
          ) : null}
          <Button size="sm" variant="ghost" icon="refresh" busy={refreshing} onClick={onReload}>
            {t('gitlab.board.reload')}
          </Button>
        </span>
      </div>
      <BusynessView busyness={board.busyness} />
      {board.id === null && board.lists.length === 0 ? <p class="gitlab-quiet">{t('gitlab.board.noBoard')}</p> : null}
      <div class="gitlab-lanes">
        {lanes.map((lane) => (
          <LaneView key={lane.key} lane={lane} />
        ))}
      </div>
    </div>
  );
}

export interface BoardTabProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  readonly now: number;
}

export function BoardTab({ model, actions }: BoardTabProps) {
  const board = useResource(model.ready ? `board|${model.linkKey}` : null, (signal) => readBoard(model.path, signal), { freshMs: 120_000 });
  if (!model.ready) {
    return <NeedsSetup what={t('gitlab.board.what')} linked={model.linked} canWrite={model.canWrite} onLink={actions.openLink} onToken={actions.openToken} />;
  }
  if (board.data === undefined && board.status !== 'error') return <SlowLoading title={t('gitlab.board.loading')} body={t('gitlab.board.slow')} />;
  if (board.data === undefined) return <ErrorState title={t('gitlab.board.failed')} body={errorReason(board.error)} onRetry={board.reload} />;
  return (
    <>
      {board.error ? (
        <p class="gitlab-inline-error" role="alert">
          <Icon name="circle-alert" size={16} />
          <span>{t('gitlab.board.reloadFailed', { reason: errorReason(board.error) })}</span>
        </p>
      ) : null}
      <BoardView board={board.data} model={model} onReload={retryOf(board)} refreshing={board.refreshing} />
    </>
  );
}
