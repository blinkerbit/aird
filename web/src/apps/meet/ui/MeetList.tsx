// The list of meetings, in sections: in a call now, upcoming, ready (the link
// works) and past. One link per meeting (/meet?id=…, so a middle click opens
// it in a new tab), with its short name, organiser and status. Past meetings
// can be cleared in one go.
import { useId, useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { useContextMenu, type MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { Meeting, MeetingStatus } from '../data/api';
import { clearPast, deleteMeeting, hideMeeting } from '../data/api';
import { formatWhen, meetingHref, meetingStatus, parseInstant } from '../data/format';
import { askDelete, reportDeleted } from './actions';
import { StatusChip } from './bits';
import { errorReason } from './errors';
import type { MeetingsState } from './hooks';

/** What the row adds before the short name: the start of an upcoming meeting, the people in a call. */
function rowLead(meeting: Meeting, status: MeetingStatus): string {
  if (status === 'in_call') return t('meet.list.inCall', { count: meeting.peopleInCall });
  const start = parseInstant(meeting.startsAt);
  return status === 'upcoming' && start !== null ? t('meet.startsAt', { when: formatWhen(start) }) : '';
}

interface RowProps {
  readonly meeting: Meeting;
  readonly status: MeetingStatus;
  readonly current: boolean;
  readonly me: string;
  /** Selecting several: the row has a tick box and a click ticks it. */
  readonly selecting: boolean;
  readonly picked: boolean;
  readonly onPick: () => void;
  readonly onMenu: (at: { x: number; y: number }) => void;
  readonly onRemove: () => void;
}

function MeetRow({ meeting, status, current, me, selecting, picked, onPick, onMenu, onRemove }: Readonly<RowProps>) {
  const meta = [rowLead(meeting, status), meeting.slug ? `//${meeting.slug}` : '', meeting.organizer && meeting.organizer !== me ? t('meet.list.by', { name: meeting.organizer }) : '']
    .filter(Boolean)
    .join(' · ');
  const title = meeting.title || t('meet.untitled');
  const mine = meeting.organizer === me;
  return (
    <div
      class="meet-item"
      data-picked={picked ? '' : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      {selecting ? <input type="checkbox" class="checkbox checkbox-sm meet-pick" checked={picked} aria-label={title} onChange={onPick} /> : null}
      <a
        class="meet-row"
        href={meetingHref(meeting.id)}
        aria-current={current ? 'page' : undefined}
        data-status={status}
        onClick={(event) => {
          if (!selecting) return;
          event.preventDefault();
          onPick();
        }}
      >
        <span class="meet-row-icon" aria-hidden="true">
          <Icon name={status === 'upcoming' ? 'calendar-clock' : 'video'} size={18} />
        </span>
        <span class="meet-row-main">
          <span class="meet-row-title">
            <span class="truncate">{title}</span>
            {meeting.visibility === 'private' ? <Icon name="lock" size={14} label={t('meet.visibility.private')} class="shrink-0 opacity-70" /> : null}
          </span>
          {meta ? <span class="meet-row-meta">{meta}</span> : null}
        </span>
        <StatusChip status={status} />
      </a>
      {selecting ? null : <IconButton icon="x" size="xs" variant="ghost" label={mine ? t('meet.row.delete', { title }) : t('meet.row.hide', { title })} onClick={onRemove} />}
    </div>
  );
}

const SECTIONS: readonly { readonly status: MeetingStatus; readonly title: MessageKey }[] = [
  { status: 'in_call', title: 'meet.list.inCallNow' },
  { status: 'upcoming', title: 'meet.list.upcoming' },
  { status: 'ready', title: 'meet.list.ready' },
  { status: 'past', title: 'meet.list.past' },
];

interface Placed {
  readonly meeting: Meeting;
  readonly status: MeetingStatus;
}

/** Meetings by section, in the server's order (newest first); upcoming ones soonest first. */
export function sectionsOf(items: readonly Meeting[], now: number): Map<MeetingStatus, Placed[]> {
  const out = new Map<MeetingStatus, Placed[]>(SECTIONS.map((section) => [section.status, []]));
  for (const meeting of items) {
    const status = meetingStatus(meeting, now);
    out.get(status)?.push({ meeting, status });
  }
  const startOf = (placed: Placed) => parseInstant(placed.meeting.startsAt) ?? Number.MAX_SAFE_INTEGER;
  out.get('upcoming')?.sort((a, b) => startOf(a) - startOf(b));
  return out;
}

/** What Clear past meetings did. */
function clearedMessage(deleted: number, hidden: number): string {
  if (deleted && hidden) return t('meet.clearedBoth', { deleted, hidden });
  if (deleted) return t('meet.clearedDeleted', { deleted });
  return hidden ? t('meet.clearedHidden', { hidden }) : t('meet.clearedNone');
}

/** Clear past meetings: asks first, then says what went. */
function useClearPast(state: MeetingsState, onCleared: (ids: readonly string[]) => void, past: readonly Placed[]) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    const ok = await confirmDialog({
      title: t('meet.clearConfirm'),
      body: t('meet.clearConfirmBody'),
      confirmLabel: t('meet.clear'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const { deleted, hidden } = await clearPast();
      toast({ message: clearedMessage(deleted, hidden), tone: 'success' });
      onCleared(past.map((placed) => placed.meeting.id));
      await state.reload();
    } catch (error) {
      toast({ message: t('meet.clearFailed', { reason: errorReason(error) }), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

interface Picking {
  readonly selecting: boolean;
  readonly picked: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
  readonly menu: (meeting: Meeting, at: { x: number; y: number }) => void;
  readonly remove: (meeting: Meeting) => void;
}

interface SectionProps {
  readonly status: MeetingStatus;
  readonly title: MessageKey;
  readonly items: readonly Placed[];
  readonly selected: string | null;
  readonly me: string;
  readonly picking: Picking;
  readonly clear?: { readonly busy: boolean; readonly run: () => Promise<void> };
}

function MeetSection({ status, title, items, selected, me, picking, clear }: Readonly<SectionProps>) {
  const headingId = useId();
  return (
    <section class="meet-group" aria-labelledby={headingId} data-status={status}>
      <div class="meet-group-head">
        <h2 id={headingId} class="meet-group-title">
          {t(title)}
        </h2>
        {clear && !picking.selecting ? (
          <Button size="xs" variant="ghost" icon="trash" busy={clear.busy} onClick={() => void clear.run()}>
            {t('meet.clearPast')}
          </Button>
        ) : null}
      </div>
      <ul class="meet-rows">
        {items.map(({ meeting, status: shown }) => (
          <li key={meeting.id}>
            <MeetRow
              meeting={meeting}
              status={shown}
              current={meeting.id === selected}
              me={me}
              selecting={picking.selecting}
              picked={picking.picked.has(meeting.id)}
              onPick={() => picking.toggle(meeting.id)}
              onMenu={(at) => picking.menu(meeting, at)}
              onRemove={() => picking.remove(meeting)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface MeetListProps {
  readonly state: MeetingsState;
  readonly selected: string | null;
  readonly me: string;
  readonly now: number;
  readonly onCreate: () => void;
  /** Clear past meetings took these off the list. */
  readonly onCleared: (ids: readonly string[]) => void;
}

/** Delete (the ones you organised) or remove from your list (everyone else's), reporting what went. */
async function removeMany(meetings: readonly Meeting[], me: string): Promise<{ deleted: number; hidden: number; failed: number; reason: string }> {
  const results = await Promise.allSettled(meetings.map((m) => (m.organizer === me ? deleteMeeting(m.id) : hideMeeting(m.id))));
  let deleted = 0;
  let hidden = 0;
  let failed = 0;
  let reason = '';
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failed += 1;
      reason ||= errorReason(result.reason);
    } else if (meetings[index]?.organizer === me) deleted += 1;
    else hidden += 1;
  });
  return { deleted, hidden, failed, reason };
}

function Sections({ state, selected, me, now, onCleared }: Readonly<Omit<MeetListProps, 'onCreate'>>) {
  const placed = sectionsOf(state.items, now);
  const past = placed.get('past') ?? [];
  const clear = useClearPast(state, onCleared, past);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const menu = useContextMenu();
  const stop = () => {
    setSelecting(false);
    setPicked(new Set());
  };
  const toggle = (id: string) =>
    setPicked((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const removeOne = async (meeting: Meeting) => {
    const title = meeting.title || t('meet.untitled');
    try {
      if (meeting.organizer === me) {
        const asked = await askDelete(meeting, title);
        if (!asked) return;
        reportDeleted(title, await deleteMeeting(meeting.id, asked.notify), asked.notify);
      } else {
        await hideMeeting(meeting.id);
        toast({ message: t('meet.hiddenToast', { title }), tone: 'success' });
      }
      onCleared([meeting.id]);
      await state.reload();
    } catch (error) {
      toast({ message: t(meeting.organizer === me ? 'meet.deleteFailed' : 'meet.hideFailed', { reason: errorReason(error) }), tone: 'error' });
    }
  };

  const removePicked = async () => {
    const chosen = state.items.filter((meeting) => picked.has(meeting.id));
    if (!chosen.length) return;
    const ok = await confirmDialog({ title: t('meet.bulkConfirm', { count: chosen.length }), body: t('meet.bulkConfirmBody'), confirmLabel: t('meet.bulkConfirmLabel'), danger: true });
    if (!ok) return;
    const { deleted, hidden, failed, reason } = await removeMany(chosen, me);
    if (deleted || hidden) toast({ message: clearedMessage(deleted, hidden), tone: 'success' });
    if (failed) toast({ message: t('meet.bulkFailed', { failed, reason }), tone: 'error' });
    onCleared(chosen.map((meeting) => meeting.id));
    stop();
    await state.reload();
  };

  const rowMenu = (meeting: Meeting, at: { x: number; y: number }) => {
    const entries: MenuEntry[] = [
      { id: 'open', label: t('meet.open'), icon: 'video', run: () => navigate(meetingHref(meeting.id)) },
      {
        id: 'select',
        label: t('meet.select'),
        icon: 'check',
        run: () => {
          setSelecting(true);
          setPicked(new Set([meeting.id]));
        },
      },
      { kind: 'separator' },
      meeting.organizer === me
        ? { id: 'delete', label: t('meet.delete'), icon: 'trash', danger: true, run: () => void removeOne(meeting) }
        : { id: 'hide', label: t('meet.hide'), icon: 'x', run: () => void removeOne(meeting) },
    ];
    menu.openAt(at, entries, meeting.title || t('meet.untitled'));
  };

  const picking: Picking = { selecting, picked, toggle, menu: rowMenu, remove: (meeting) => void removeOne(meeting) };
  const everyId = state.items.map((meeting) => meeting.id);
  return (
    <>
      <div class="meet-selectbar" data-on={selecting ? '' : undefined}>
        {selecting ? (
          <>
            <span class="meet-selectbar-count" role="status">
              {t('meet.selectCount', { count: picked.size })}
            </span>
            <Button size="xs" variant="ghost" onClick={() => setPicked(picked.size === everyId.length ? new Set() : new Set(everyId))}>
              {t('meet.selectAll')}
            </Button>
            <Button size="xs" variant="danger" icon="trash" disabled={picked.size === 0} onClick={() => void removePicked()}>
              {t('meet.delete')}
            </Button>
            <Button size="xs" variant="ghost" onClick={stop}>
              {t('meet.selectCancel')}
            </Button>
          </>
        ) : (
          <Button size="xs" variant="ghost" icon="check" onClick={() => setSelecting(true)}>
            {t('meet.select')}
          </Button>
        )}
      </div>
      {SECTIONS.map(({ status, title }) => {
        const items = placed.get(status) ?? [];
        if (!items.length) return null;
        return <MeetSection key={status} status={status} title={title} items={items} selected={selected} me={me} picking={picking} clear={status === 'past' ? clear : undefined} />;
      })}
      {menu.element}
    </>
  );
}

export function MeetList({ state, selected, me, now, onCreate, onCleared }: Readonly<MeetListProps>) {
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
      <Sections state={state} selected={selected} me={me} now={now} onCleared={onCleared} />
    </nav>
  );
}
