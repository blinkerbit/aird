// One meeting: status, who can open it, its link, and what you can do with
// it. Everyone can join (while it is live), copy the link, add it to a chat
// and open its chat; the organiser can also edit, end and delete it.
import type { JSX } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import type { EntityRef } from '@contracts/wire.generated';
import { setSelection, useAction } from '@actions';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { myTags, type UserTag } from '@shell/parts/tags';
import type { Meeting, MeetingDetail } from '../data/api';
import { deleteMeeting, endMeeting } from '../data/api';
import { meetingLink, meetingStatus, whenLine } from '../data/format';
import { JoinNotice, StatusChip, VisibilityChip } from './bits';
import { errorReason, isMissing } from './errors';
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
  readonly onDeleted: () => void;
}

function useOwnerActions({ meeting, reload, onListChanged, onDeleted }: Pick<ViewProps, 'meeting' | 'reload' | 'onListChanged' | 'onDeleted'>) {
  const [busy, setBusy] = useState<'end' | 'delete' | null>(null);
  const title = meeting.title || t('meet.untitled');
  const end = async () => {
    const ok = await confirmDialog({ title: t('meet.endConfirm', { title }), body: t('meet.endConfirmBody'), confirmLabel: t('meet.end') });
    if (!ok) return;
    setBusy('end');
    try {
      await endMeeting(meeting.id);
      toast({ message: t('meet.endedToast', { title }), tone: 'success' });
      onListChanged();
      await reload();
    } catch (error) {
      toast({ message: t('meet.endFailed', { reason: errorReason(error) }), tone: 'error' });
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    const ok = await confirmDialog({ title: t('meet.deleteConfirm', { title }), body: t('meet.deleteConfirmBody'), confirmLabel: t('meet.delete'), danger: true });
    if (!ok) return;
    setBusy('delete');
    try {
      await deleteMeeting(meeting.id);
      toast({ message: t('meet.deletedToast', { title }), tone: 'success' });
      onDeleted();
    } catch (error) {
      toast({ message: t('meet.deleteFailed', { reason: errorReason(error) }), tone: 'error' });
      setBusy(null);
    }
  };
  return { busy, end, remove };
}

function MeetingView({ meeting, detail, failed, me, now, reload, onListChanged, onDeleted }: Readonly<ViewProps>) {
  const headingId = useId();
  const phone = useBreakpoint() === 'phone';
  const mine = meeting.organizer !== '' && meeting.organizer === me;
  const status = meetingStatus(meeting, now);
  const title = meeting.title || t('meet.untitled');
  const link = meetingLink(meeting);
  const stale = () => {
    onListChanged();
    void reload();
  };
  const join = useJoin(meeting, title, me, stale);
  const owner = useOwnerActions({ meeting, reload, onListChanged, onDeleted });
  const editor = useDialog<MeetingDetail>();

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
        </div>
        <p class="meet-detail-meta">
          {mine ? t('meet.byYou') : t('meet.byName', { name: meeting.organizer })}
          <span aria-hidden="true">{' · '}</span>
          {whenLine(meeting, now)}
        </p>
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
        {status === 'live' ? (
          <Button variant="primary" icon="video" onClick={join.join}>
            {t('meet.join')}
          </Button>
        ) : null}
        <Button icon="copy" onClick={copy}>
          {t('meet.copyLink')}
        </Button>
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
        {mine ? (
          <span class="meet-owner-actions" role="group" aria-label={t('meet.ownerActions')}>
            <Button icon="pencil" variant="ghost" disabled={!detail} onClick={() => detail && editor.show(detail)}>
              {t('meet.edit')}
            </Button>
            {status === 'live' ? (
              <Button icon="circle-x" variant="ghost" busy={owner.busy === 'end'} onClick={() => void owner.end()}>
                {t('meet.end')}
              </Button>
            ) : null}
            <Button icon="trash" variant="danger" busy={owner.busy === 'delete'} onClick={() => void owner.remove()}>
              {t('meet.delete')}
            </Button>
          </span>
        ) : null}
      </div>
      {join.problem ? <JoinNotice problem={join.problem} onRetry={join.join} onDismiss={join.dismiss} /> : null}

      <LinkBlock meeting={meeting} link={link} />
      <PeopleBlock meeting={meeting} detail={detail} me={me} />
      {mine && detail?.tagIds?.length ? <TagsBlock ids={detail.tagIds} /> : null}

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
