// A '//meeting' reference's peek and large view. The peek: when it is, who
// can open it and who's in the call, and Join (with a pulsing "Live now"
// while a call runs). The large view is the meeting's own detail, as in Meet
// (MeetDetail), so everything Meet offers is there.
import type { RefPeekProps, RefViewProps } from '@contracts/refs';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { closePeek, closeRefViewer } from '@kit/ref';
import { ErrorState, Skeleton } from '@kit/states';
import { invalidateRefs } from '@lib/refs/resolve';
import { t } from '@shell';
import type { MeetingDetail } from '../data/api';
import { meetingStatus, scheduleLine, whenLine } from '../data/format';
import { looksSealed } from '../data/sealed';
import { JoinNotice, StatusChip } from './bits';
import { errorReason, isMissing } from './errors';
import { useMeeting, useMeName, useNow } from './hooks';
import { MeetDetail } from './MeetDetail';
import { useJoin } from './useJoin';

/** People shown by name in the peek; the rest are "and N more". */
const MAX_PEOPLE = 8;

function People({ meeting, me }: { readonly meeting: MeetingDetail; readonly me: string }) {
  if (meeting.visibility === 'public') return <p class="text-sm text-fg-muted">{t('meet.peoplePublic')}</p>;
  const names = meeting.participants.includes(meeting.organizer) ? meeting.participants : [meeting.organizer, ...meeting.participants];
  const shown = names.slice(0, MAX_PEOPLE);
  return (
    <section class="flex flex-col gap-1">
      <h4 class="meet-ref-heading">{t('meet.people')}</h4>
      <ul class="meet-ref-people">
        {shown.map((name) => (
          <li key={name} class="meet-ref-person">
            <Avatar person={{ username: name, avatarUrl: `/api/avatar/${encodeURIComponent(name)}` }} size={20} label="" />
            <span class="truncate">{name}</span>
            {name === meeting.organizer ? <span class="meet-role">{t('meet.organiser')}</span> : null}
            {name === me && name !== meeting.organizer ? <span class="meet-role">{t('meet.you')}</span> : null}
          </li>
        ))}
        {names.length > shown.length ? <li class="meet-ref-more">{t('meet.refs.more', { count: names.length - shown.length })}</li> : null}
      </ul>
    </section>
  );
}

export function MeetRefPeek({ item }: RefPeekProps) {
  const id = item.entity?.id ?? '';
  const state = useMeeting(id);
  const me = useMeName();
  const now = useNow(30_000);
  const meeting = state.meeting;
  // The ref's own title may be the sealed text: show it only when plain (the meeting's is opened on the device).
  const title = meeting?.title || (looksSealed(item.title) ? '' : item.title) || t('meet.untitled');
  const join = useJoin(meeting, title, me, () => {
    invalidateRefs('meet');
    void state.reload();
  });
  if (state.status === 'error' && !meeting) {
    return isMissing(state.error) ? (
      <p class="text-sm text-fg-muted">{t('meet.missingBody')}</p>
    ) : (
      <ErrorState title={t('meet.detailFailed')} body={errorReason(state.error)} onRetry={state.reload} />
    );
  }
  if (!meeting) return <Skeleton lines={3} />;
  const status = meetingStatus(meeting, now);
  const live = status === 'in_call';
  const when = meeting.startsAt ? scheduleLine(meeting) : '';
  const line = whenLine(meeting, now);
  return (
    <div class="meet-ref-peek" data-status={status}>
      <div class="flex flex-wrap items-center gap-2">
        {live ? (
          <span class="meet-ref-live" role="status">
            <span class="kit-ref-live-dot" aria-hidden="true" />
            {t('core.refs.live.now')}
          </span>
        ) : (
          <StatusChip status={status} />
        )}
        {when ? <span class="text-sm">{when}</span> : null}
      </div>
      {line && line !== when ? <p class="text-sm text-fg-muted">{line}</p> : null}
      <People meeting={meeting} me={me} />
      {status === 'past' ? null : (
        <div class="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={live ? 'primary' : 'soft'}
            icon="video"
            disabled={!me}
            onClick={async () => {
              await join.join();
              closePeek();
              closeRefViewer();
            }}
          >
            {t('meet.join')}
          </Button>
        </div>
      )}
      {join.problem ? <JoinNotice problem={join.problem} onRetry={join.join} onDismiss={join.dismiss} /> : null}
    </div>
  );
}

export function MeetRefView({ item, onClose }: RefViewProps) {
  const id = item.entity?.id ?? '';
  const me = useMeName();
  const now = useNow();
  return (
    <div class="meet-ref-view">
      <MeetDetail
        id={id}
        fallback={null}
        me={me}
        now={now}
        onListChanged={() => invalidateRefs('meet')}
        onDeleted={() => {
          invalidateRefs('meet');
          onClose();
        }}
      />
    </div>
  );
}
