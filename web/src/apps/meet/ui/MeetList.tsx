// The list of meetings: one link per meeting (/meet?id=…, so a middle click
// opens it in a new tab), with its short name, organiser and a Live badge.
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import type { Meeting } from '../data/api';
import { meetingHref, meetingStatus } from '../data/format';
import { StatusChip } from './bits';
import { errorReason } from './errors';
import type { MeetingsState } from './hooks';

function MeetRow({ meeting, current, me, now }: Readonly<{ meeting: Meeting; current: boolean; me: string; now: number }>) {
  const status = meetingStatus(meeting, now);
  const meta = [meeting.slug ? `//${meeting.slug}` : '', meeting.organizer && meeting.organizer !== me ? t('meet.list.by', { name: meeting.organizer }) : '']
    .filter(Boolean)
    .join(' · ');
  return (
    <a class="meet-row" href={meetingHref(meeting.id)} aria-current={current ? 'page' : undefined} data-status={status}>
      <span class="meet-row-icon" aria-hidden="true">
        <Icon name="video" size={18} />
      </span>
      <span class="meet-row-main">
        <span class="meet-row-title">
          <span class="truncate">{meeting.title || t('meet.untitled')}</span>
          {meeting.visibility === 'private' ? <Icon name="lock" size={14} label={t('meet.visibility.private')} class="shrink-0 opacity-70" /> : null}
        </span>
        {meta ? <span class="meet-row-meta">{meta}</span> : null}
      </span>
      <StatusChip status={status} />
    </a>
  );
}

export interface MeetListProps {
  readonly state: MeetingsState;
  readonly selected: string | null;
  readonly me: string;
  readonly now: number;
  readonly onCreate: () => void;
}

export function MeetList({ state, selected, me, now, onCreate }: Readonly<MeetListProps>) {
  if (state.status === 'loading') {
    return (
      <div class="meet-list" aria-busy="true">
        <p class="sr-only" role="status">
          {t('meet.list.loading')}
        </p>
        <Skeleton lines={2} avatar />
        <Skeleton lines={2} avatar />
        <Skeleton lines={2} avatar />
      </div>
    );
  }
  if (!state.items.length && state.status === 'error') {
    return <ErrorState title={t('meet.list.failed')} body={errorReason(state.error)} onRetry={state.reload} />;
  }
  if (!state.items.length) {
    return (
      <EmptyState
        icon="video"
        title={t('meet.list.empty')}
        body={t('meet.list.emptyBody')}
        action={
          <Button variant="primary" icon="plus" onClick={onCreate}>
            {t('meet.new')}
          </Button>
        }
      />
    );
  }
  return (
    <nav class="meet-list" aria-label={t('meet.list.label')} aria-busy={state.refreshing ? 'true' : undefined}>
      {state.status === 'error' ? (
        <div class="meet-list-stale" role="alert">
          <Icon name="cloud-off" size={16} />
          <span class="min-w-0 flex-1">{t('meet.list.stale')}</span>
          <Button size="xs" variant="ghost" icon="refresh" onClick={state.reload}>
            {t('core.action.retry')}
          </Button>
        </div>
      ) : null}
      <ul class="meet-rows">
        {state.items.map((meeting) => (
          <li key={meeting.id}>
            <MeetRow meeting={meeting} current={meeting.id === selected} me={me} now={now} />
          </li>
        ))}
      </ul>
    </nav>
  );
}
