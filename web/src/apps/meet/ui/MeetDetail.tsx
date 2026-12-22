// One meeting: status, who can open it, its link, and what you can do with
// it. Everyone can join (while the link works), copy the link, add it to a
// chat and open its chat. The organiser can also edit it, end a running call
// for everyone and delete it; everyone else can remove it from their list.
import type { JSX } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import type { EntityRef } from '@contracts/wire.generated';
import { setSelection, useAction } from '@actions';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { localTimeZone, toISODate, todayIn } from '@lib/time';
import { navigate, t } from '@shell';
import { myTags, type UserTag } from '@shell/parts/tags';
import type { Meeting, MeetingDetail } from '../data/api';
import { meetingLink, meetingStatus, parseInstant, scheduleLine, whenLine } from '../data/format';
import { sealIfDue } from '../data/save';
import { JoinNotice, StatusChip, VisibilityChip } from './bits';
import { MeetE2EEBadge } from './e2ee';
import { errorReason, isMissing } from './errors';
import { useMeetingActions } from './actions';
import { CallKeyLink } from './call-link';
import { useDialog, useMeeting } from './hooks';
import { MeetDialog } from './MeetDialog';
import { useJoin } from './useJoin';

async function copyText(text: string): Promise<void> {
  const clipboard = (navigator as Partial<Navigator>).clipboard;
  if (typeof clipboard?.writeText !== 'function') throw new Error('clipboard');
  await clipboard.writeText(text);
}

function BackLink() {
  return (
    <a class="btn btn-ghost btn-sm meet-back" href="/meet">
      <Icon name="arrow-left" size={18} />
      {t('meet.allMeetings')}
    </a>
  );
}

function PeopleBlock({ meeting, detail, me }: Readonly<{ meeting: Meeting; detail: MeetingDetail | null; me: string }>) {
  const headingId = useId();
  let body: JSX.Element;
  if (meeting.visibility === 'public') {
    body = <p class="text-sm text-fg-muted">{t('meet.peoplePublic')}</p>;
  } else if (detail) {
    const names = detail.participants.includes(meeting.organizer) ? detail.participants : [meeting.organizer, ...detail.participants];
    body = (
      <ul class="meet-people">
        {names.map((name) => (
          <li key={name} class="meet-person">
            <Avatar person={{ username: name }} size={28} label="" />
            <span class="min-w-0 flex-1 truncate">{name}</span>
            {name === meeting.organizer ? <span class="meet-role">{t('meet.organiser')}</span> : null}
            {name === me && name !== meeting.organizer ? <span class="meet-role">{t('meet.you')}</span> : null}
          </li>
        ))}
      </ul>
    );
  } else {
    body = <Skeleton lines={2} avatar />;
  }
  return (
    <section class="meet-section" aria-labelledby={headingId}>
      <h3 id={headingId} class="meet-section-title">
        {t('meet.people')}
      </h3>
      {body}
    </section>
  );
}

/** The organiser's tags on the meeting, by name. */
function TagsBlock({ ids }: Readonly<{ ids: readonly number[] }>) {
  const headingId = useId();
  const [tags, setTags] = useState<readonly UserTag[] | null>(null);
  const key = ids.join(',');
  useEffect(() => {
    let live = true;
    myTags().then(
      (all) => {
        if (live) setTags(all.filter((tag) => ids.includes(tag.id)));
      },
      () => {
        if (live) setTags([]);
      },
    );
    return () => {
      live = false;
    };
  }, [key]);
  if (tags?.length === 0) return null;
  return (
    <section class="meet-section" aria-labelledby={headingId}>
      <h3 id={headingId} class="meet-section-title">
        {t('meet.tags')}
      </h3>
      {tags ? (
        <ul class="meet-tags">
          {tags.map((tag) => (
            <li key={tag.id}>
              <Chip label={tag.name} icon="tag" size="sm" />
            </li>
          ))}
        </ul>
      ) : (
        <Skeleton lines={1} />
      )}
    </section>
  );
}

function LinkBlock({ meeting, link }: Readonly<{ meeting: Meeting; link: string }>) {
  return (
    <section class="meet-section">
      <TextField
        label={t('meet.link')}
        hint={meeting.slug ? t('meet.mentionHint', { slug: meeting.slug }) : undefined}
        readOnly
        value={link}
        onValue={() => undefined}
        onFocus={(event) => event.currentTarget.select()}
        icon="link"
        inputClass="meet-link-input"
      />
    </section>
  );
}

interface ViewProps {
  readonly meeting: Meeting;
  readonly detail: MeetingDetail | null;
  /** The full meeting couldn't be read; the list's row is shown instead. */
  readonly failed: boolean;
  readonly me: string;
  readonly now: number;
  readonly reload: () => Promise<void>;
  readonly onListChanged: () => void;
  /** It left this person's list: deleted, or removed from it. */
  readonly onDeleted: () => void;
}

/** The calendar on the day of a scheduled meeting. */
function calendarHref(meeting: Pick<Meeting, 'startsAt'>): string {
  const start = parseInstant(meeting.startsAt);
  return start === null ? '/calendar' : `/calendar?date=${toISODate(todayIn(localTimeZone(), start))}`;
}

/** When a scheduled meeting is, and (for the organiser) where its time changes. */
function ScheduleBlock({ meeting, owner }: Readonly<{ meeting: Meeting; owner: boolean }>) {
  const when = scheduleLine(meeting);
  const scheduled = meeting.kind === 'scheduled';
  if (!when && !(owner && scheduled)) return null;
  return (
    <div class="meet-schedule">
      {when ? (
        <p class="meet-schedule-when">
          <Icon name="calendar" size={16} />
          <span>{when}</span>
        </p>
      ) : null}
      {owner && scheduled ? (
        <p class="meet-schedule-note">
          <span>{t('meet.timeInCalendar')}</span>{' '}
          <a class="meet-text-link" href={calendarHref(meeting)}>
            {t('meet.openCalendar')}
          </a>
        </p>
      ) : null}
    </div>
  );
}

/** The organiser's calendar names an end-to-end meeting "Aird meeting": say so. */
function CalendarNote({ meeting, owner }: Readonly<{ meeting: Meeting; owner: boolean }>) {
  if (!meeting.e2e || !meeting.calendarEvent || !owner) return null;
  return <p class="meet-schedule-note">{t('meet.e2e.calendarNote')}</p>;
}

/** Its space became end-to-end after it was made: the organiser's device seals the plain title. */
function useSealIfDue(detail: MeetingDetail | null, me: string, reload: () => Promise<unknown>): void {
  useEffect(() => {
    if (!detail) return;
    void sealIfDue(detail, me).then((sealed) => {
      if (sealed) void reload();
    });
  }, [detail, me]);
}

function MeetingView({ meeting, detail, failed, me, now, reload, onListChanged, onDeleted }: Readonly<ViewProps>) {
  const headingId = useId();
  const phone = useBreakpoint() === 'phone';
  const mine = meeting.organizer !== '' && meeting.organizer === me;
  const owner = meeting.canDelete ?? mine;
  const status = meetingStatus(meeting, now);
  const title = meeting.title || t('meet.untitled');
  const link = meetingLink(meeting);
  const stale = () => {
    onListChanged();
    void reload();
  };
  const join = useJoin(meeting, title, me, stale);
  const actions = useMeetingActions({ meeting, reload, onListChanged, onDeleted });
  const editor = useDialog<MeetingDetail>();
  useSealIfDue(detail, me, reload);

  // What actions act on: other sections' actions (chat's "send to") see this meeting.
  useEffect(() => {
    const ref: EntityRef = { kind: 'meet.room', id: meeting.id, title, url: link };
    setSelection([ref]);
    return () => setSelection([]);
  }, [meeting.id, title, link]);
  const sendTo = useAction('chat.send-to');
  const chatId = detail?.conversationId ?? '';

  const copy = async () => {
    try {
      await copyText(link);
      toast({ message: t('meet.copied'), tone: 'success' });
    } catch (error) {
      toast({ message: t('meet.copyFailed'), tone: 'error' });
      throw error;
    }
  };

  return (
    <article class="meet-detail" aria-labelledby={headingId}>
      {phone ? <BackLink /> : null}
      <header class="meet-detail-header">
        <h2 id={headingId} class="meet-detail-title">
          {title}
        </h2>
        <div class="meet-chips">
          <StatusChip status={status} />
          <VisibilityChip visibility={meeting.visibility} />
          <MeetE2EEBadge meeting={meeting} />
        </div>
        <p class="meet-detail-meta">
          {mine ? t('meet.byYou') : t('meet.byName', { name: meeting.organizer })}
          <span aria-hidden="true">{' · '}</span>
          {whenLine(meeting, now)}
        </p>
        <ScheduleBlock meeting={meeting} owner={owner} />
        <CalendarNote meeting={meeting} owner={owner} />
      </header>
      {failed ? (
        <div class="meet-inline-alert" role="alert">
          <Icon name="circle-alert" size={16} />
          <span class="min-w-0 flex-1">{t('meet.detailPartial')}</span>
          <Button size="xs" variant="ghost" icon="refresh" onClick={reload}>
            {t('core.action.retry')}
          </Button>
        </div>
      ) : null}

      <div class="meet-actions" role="group" aria-label={t('meet.actions')}>
        {status === 'past' ? null : (
          <Button variant="primary" icon="video" onClick={join.join}>
            {t('meet.join')}
          </Button>
        )}
        <Button icon="copy" onClick={copy}>
          {t('meet.copyLink')}
        </Button>
        {status === 'past' ? null : <CallKeyLink meeting={meeting} link={link} />}
        {sendTo ? (
          <Button icon="send" busy={sendTo.running} onClick={() => void sendTo.run()}>
            {t('meet.addToChat')}
          </Button>
        ) : null}
        {chatId ? (
          <Button icon="message" variant="ghost" onClick={() => navigate(`/chat?c=${encodeURIComponent(chatId)}`)}>
            {t('meet.openChat')}
          </Button>
        ) : null}
        {owner ? (
          <span class="meet-owner-actions" role="group" aria-label={t('meet.ownerActions')}>
            <Button icon="pencil" variant="ghost" disabled={!detail} onClick={() => detail && editor.show(detail)}>
              {t('meet.edit')}
            </Button>
            {status === 'in_call' ? (
              <Button icon="circle-x" variant="ghost" busy={actions.busy === 'end'} disabled={actions.busy !== null && actions.busy !== 'end'} onClick={() => void actions.end()}>
                {t('meet.endCall')}
              </Button>
            ) : null}
            <Button icon="trash" variant="danger" busy={actions.busy === 'delete'} disabled={actions.busy !== null && actions.busy !== 'delete'} onClick={() => void actions.remove()}>
              {t('meet.delete')}
            </Button>
          </span>
        ) : (
          <span class="meet-owner-actions">
            <Button icon="eye-off" variant="ghost" busy={actions.busy === 'hide'} onClick={() => void actions.hide()}>
              {t('meet.hide')}
            </Button>
          </span>
        )}
      </div>
      {join.problem ? <JoinNotice problem={join.problem} onRetry={join.join} onDismiss={join.dismiss} organiser={mine} /> : null}

      <LinkBlock meeting={meeting} link={link} />
      <PeopleBlock meeting={meeting} detail={detail} me={me} />
      {owner && detail?.tagIds?.length ? <TagsBlock ids={detail.tagIds} /> : null}

      {editor.key ? (
        <MeetDialog
          key={editor.key}
          open={editor.open}
          existing={editor.value}
          me={me}
          onClose={editor.hide}
          onSaved={() => {
            editor.hide();
            toast({ message: t('meet.savedToast'), tone: 'success' });
            onListChanged();
            void reload();
          }}
        />
      ) : null}
    </article>
  );
}

export interface MeetDetailProps {
  readonly id: string;
  /** The list's row for it, shown while the rest loads. */
  readonly fallback: Meeting | null;
  readonly me: string;
  readonly now: number;
  readonly onListChanged: () => void;
  readonly onDeleted: () => void;
}

export function MeetDetail({ id, fallback, me, now, onListChanged, onDeleted }: Readonly<MeetDetailProps>) {
  const state = useMeeting(id);
  const phone = useBreakpoint() === 'phone';
  if (state.status === 'error' && (isMissing(state.error) || !fallback)) {
    const missing = isMissing(state.error);
    return (
      <div class="meet-detail">
        {phone ? <BackLink /> : null}
        {missing ? (
          <EmptyState icon="circle-help" title={t('meet.missing')} body={t('meet.missingBody')} />
        ) : (
          <ErrorState title={t('meet.detailFailed')} body={errorReason(state.error)} onRetry={state.reload} />
        )}
      </div>
    );
  }
  const shown = state.meeting ?? fallback;
  if (!shown) {
    return (
      <div class="meet-detail" aria-busy="true">
        <p class="sr-only" role="status">
          {t('meet.loadingOne')}
        </p>
        <Skeleton lines={4} />
      </div>
    );
  }
  return (
    <MeetingView
      meeting={shown}
      detail={state.meeting}
      failed={state.status === 'error'}
      me={me}
      now={now}
      reload={state.reload}
      onListChanged={onListChanged}
      onDeleted={onDeleted}
    />
  );
}
