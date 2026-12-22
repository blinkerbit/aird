// An event reference's peek and large view. Your own event (or one in a
// calendar you can reach) is read from the calendar now: when it is in your
// time zone, where, who's coming and their answers, and Yes / Maybe / No when
// you're invited. Someone else's comes as the read-only copy they shared with
// the place (its times shown in your zone), saying so when it moved since.
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { RefPeekProps, RefViewProps, ResolvedRef } from '@contracts/refs';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { openSharedCopy } from '@kit/ref';
import { RichText } from '@kit/rich-text';
import { Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { fetchShare, type RefShare } from '@lib/refs/api';
import { formatLocale } from '@lib/time';
import { t, useMe } from '@shell';
import { failureText, useMyAddresses } from '../data';
import { spanText, zoneCity } from '../format';
import { descriptionText, isHtmlDescription, placeName } from '../model/links';
import { firstCalendar, occurrenceKey } from '../model/occurrences';
import type { Occurrence } from '../model/occurrences';
import { addressOf, guests, myStatus } from '../model/people';
import { eventTarget, instanceAt, snapshotSpan } from '../model/refs';
import type { EventSnapshot, SnapshotPerson } from '../model/refs';
import { eventSpan, isRecurring, nextInstance, rulesOf } from '../model/recur';
import { describeRules } from '../model/repeat';
import { HOUR_MS } from '../model/time';
import type { CalendarEvent, ParticipationStatus } from '../model/types';
import { registerCalendarIcons } from '../icons';
import { answer } from '../ops';
import { displayZone, loadEvent } from '../refs';
import { PlainDescription } from './description';

interface Span {
  readonly start: number;
  readonly end: number;
  readonly allDay: boolean;
}

interface Person {
  readonly name: string;
  readonly email: string;
  readonly status: string;
}

/** Your own event, as it is now. */
interface Own {
  readonly state: 'own';
  readonly account: string;
  readonly base: CalendarEvent;
  /** This time of it (the next one for a whole repeat). */
  readonly event: CalendarEvent;
  /** Set when the reference is to one time of a repeat. */
  readonly recurrenceId: string | null;
  /** The time shown's own recurrence id (for answering one time). */
  readonly shownId: string | null;
  readonly span: Span;
}

interface Shared {
  readonly state: 'shared';
  readonly snapshot: EventSnapshot;
  readonly span: Span | null;
}

type Detail = { readonly state: 'loading' } | { readonly state: 'missing' } | { readonly state: 'failed' } | Own | Shared;

async function ownDetail(item: ResolvedRef): Promise<Detail> {
  const entity = item.entity;
  if (!entity?.id) return { state: 'missing' };
  const target = eventTarget(entity.id);
  const found = await loadEvent(entity.accountId, target.eventId, true);
  if (!found) return { state: 'missing' };
  const zone = displayZone();
  const base = found.event;
  const allDay = Boolean(base.showWithoutTime);
  if (target.recurrenceId) {
    const instance = instanceAt(base, target.recurrenceId, zone);
    if (!instance) return { state: 'missing' };
    return { state: 'own', account: found.account, base, event: instance.event, recurrenceId: target.recurrenceId, shownId: target.recurrenceId, span: { start: instance.start, end: instance.end, allDay } };
  }
  const next = isRecurring(base) ? nextInstance(base, Date.now() - HOUR_MS, zone) : null;
  const span = next ? { start: next.start, end: next.end } : eventSpan(base, zone);
  return { state: 'own', account: found.account, base, event: next?.event ?? base, recurrenceId: null, shownId: next?.recurrenceId ?? null, span: { ...span, allDay } };
}

async function sharedDetail(shareId: string, signal: AbortSignal): Promise<Detail> {
  const share = await fetchShare<RefShare | null>(shareId, signal);
  let raw = share?.snapshot;
  if (!share || !raw || typeof raw !== 'object') return { state: 'missing' };
  // End to end: the copy opens on this device (kit/ref); one it can't open shows as not loaded.
  if ('e2e' in raw) raw = (await openSharedCopy({ ...share, id: share.id || shareId })).snapshot;
  const snapshot = raw as unknown as EventSnapshot;
  return { state: 'shared', snapshot, span: snapshotSpan(snapshot) };
}

/** The event behind a reference, read again whenever the reference's answer changes. */
function useDetail(item: ResolvedRef): Detail {
  const [detail, setDetail] = useState<Detail>({ state: 'loading' });
  const key = `${item.kind}:${item.name}:${item.shareId ?? ''}:${item.entity?.id ?? ''}:${JSON.stringify(item.live ?? null)}`;
  useEffect(() => {
    const abort = new AbortController();
    setDetail({ state: 'loading' });
    const load = item.shareId ? sharedDetail(item.shareId, abort.signal) : ownDetail(item);
    load.then(
      (found) => {
        if (!abort.signal.aborted) setDetail(found);
      },
      () => {
        if (!abort.signal.aborted) setDetail({ state: 'failed' });
      },
    );
    return () => abort.abort();
  }, [key]);
  return detail;
}

function Line({ icon, children, muted = false }: Readonly<{ icon: string; children: ComponentChildren; muted?: boolean }>) {
  return (
    <p class={`flex items-start gap-2${muted ? ' text-fg-muted' : ''}`}>
      <Icon name={icon} size={16} class="mt-0.5 shrink-0" />
      <span class="min-w-0 flex-1 break-words">{children}</span>
    </p>
  );
}

/** When, in your zone; in the event's own zone too when that reads differently. */
function When({ span, eventZone }: Readonly<{ span: Span; eventZone: string }>) {
  const locale = formatLocale();
  // A copy's all-day days are kept as UTC midnights: read them in UTC (the same days everywhere).
  const zone = span.allDay ? 'UTC' : displayZone();
  const mine = spanText(span, zone, locale);
  const theirs = !span.allDay && eventZone ? spanText(span, eventZone, locale) : mine;
  return (
    <>
      <Line icon="clock">{mine}</Line>
      {theirs === mine ? null : (
        <Line icon="globe" muted>
          {t('calendar.card.eventTime', { time: theirs, zone: zoneCity(eventZone) })}
        </Line>
      )}
    </>
  );
}

function movedText(from: string, allDay: boolean): string | null {
  const start = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(from) ? `${from}T00:00:00Z` : from);
  if (!Number.isFinite(start)) return null;
  return t('calendar.ref.movedFrom', { when: spanText({ start, end: start, allDay }, allDay ? 'UTC' : displayZone(), formatLocale()) });
}

function personOf(value: SnapshotPerson | string): Person {
  if (typeof value === 'string') return { name: '', email: value, status: '' };
  return { name: value.name ?? '', email: value.email ?? '', status: value.status ?? '' };
}

const STATUS_ICON: Readonly<Record<string, string>> = { accepted: 'check', declined: 'x', tentative: 'circle-help' };

/** Who's coming: the counts, then the people (the first few in the small card). */
function People({ people, compact }: Readonly<{ people: readonly Person[]; compact: boolean }>) {
  const [all, setAll] = useState(false);
  if (!people.length) return null;
  const count = (status: string) => people.filter((person) => person.status === status).length;
  const yes = count('accepted');
  const no = count('declined');
  const maybe = count('tentative');
  const shown = all || !compact ? people : people.slice(0, 4);
  return (
    <div class="flex flex-col gap-1" aria-label={t('calendar.ref.people')}>
      <Line icon="users">{t('calendar.guests.counts', { yes, no, maybe, waiting: people.length - yes - no - maybe })}</Line>
      <ul class="flex flex-col gap-1 ps-6">
        {shown.map((person, index) => (
          <li key={`${index}:${person.email || person.name}`} class="flex items-center gap-2">
            <Avatar person={{ name: person.name || undefined, email: person.email || undefined }} size={20} />
            <span class="min-w-0 flex-1 truncate">{person.name || person.email}</span>
            {STATUS_ICON[person.status] ? <Icon name={STATUS_ICON[person.status] ?? 'clock'} size={14} label={t(`calendar.ref.status.${person.status}`)} /> : null}
          </li>
        ))}
      </ul>
      {people.length > shown.length ? (
        <button type="button" class="cal-link-btn ms-6 self-start text-sm" onClick={() => setAll(true)}>
          {t('calendar.moreCount', { n: people.length - shown.length })}
        </button>
      ) : null}
    </div>
  );
}

function occurrenceOf(detail: Own, mine: ReadonlySet<string>): Occurrence {
  const { base, event, span } = detail;
  return {
    key: occurrenceKey(detail.account, base.id, detail.shownId),
    account: detail.account,
    eventId: base.id,
    recurrenceId: detail.shownId,
    event,
    base,
    calendarId: firstCalendar(base),
    tone: 'neutral',
    start: span.start,
    end: span.end,
    allDay: span.allDay,
    status: event.status ?? 'confirmed',
    myStatus: myStatus(event, mine),
    free: event.freeBusyStatus === 'free',
    copy: null,
    pending: false,
  };
}

/** Yes / Maybe / No, for an event you're invited to (one time of a repeat, or all of it). */
function Answer({ detail }: Readonly<{ detail: Own }>) {
  const me = useMe();
  const mine = useMyAddresses(detail.account, [me?.mail.primary]);
  const status = myStatus(detail.event, mine);
  const [picked, setPicked] = useState<ParticipationStatus | null>(null);
  if (status === null) return null;
  const now = picked ?? status;
  const respond = async (next: ParticipationStatus) => {
    try {
      await answer(occurrenceOf(detail, mine), next, mine, undefined, detail.recurrenceId ? 'this' : 'all');
      setPicked(next);
    } catch (failure) {
      toast({ message: failureText(failure), tone: 'error' });
      throw failure;
    }
  };
  const choice = (value: ParticipationStatus, icon: 'check' | 'circle-help' | 'x', label: string) => (
    <Button size="sm" variant={now === value ? 'primary' : 'secondary'} icon={icon} aria-pressed={now === value} onClick={() => respond(value)} onError={() => undefined}>
      {label}
    </Button>
  );
  return (
    <div class="flex flex-col gap-1">
      <p class="font-medium">{t('calendar.rsvp.question')}</p>
      <div class="flex flex-wrap items-center gap-1" role="group" aria-label={t('calendar.rsvp.label')}>
        {choice('accepted', 'check', t('calendar.rsvp.yes'))}
        {choice('tentative', 'circle-help', t('calendar.rsvp.maybe'))}
        {choice('declined', 'x', t('calendar.rsvp.no'))}
      </div>
    </div>
  );
}

/** The notes: HTML ones (from Outlook and Google invites) through RichText, plain ones with chips. */
function Description({ event, text }: Readonly<{ event: CalendarEvent; text: string }>) {
  if (isHtmlDescription(event)) return <RichText html={event.description ?? ''} class="cal-card-description cal-rich" />;
  return <PlainDescription text={text} class="cal-card-description" />;
}

function OwnBody({ item, detail, compact }: Readonly<{ item: ResolvedRef; detail: Own; compact: boolean }>) {
  const { base, event } = detail;
  const place = placeName(event);
  const people = guests(event).map((person) => ({ name: person.name ?? '', email: addressOf(person) ?? '', status: person.participationStatus ?? '' }));
  const moved = item.live?.moved === true && typeof item.live.movedFrom === 'string' ? movedText(item.live.movedFrom, detail.span.allDay) : null;
  const description = compact ? '' : descriptionText(event).trim();
  const repeats = isRecurring(base);
  return (
    <>
      <When span={detail.span} eventZone={event.timeZone ?? ''} />
      {repeats && !detail.recurrenceId ? (
        <Line icon="repeat" muted>
          {describeRules(rulesOf(base), base.start)}
        </Line>
      ) : null}
      {detail.recurrenceId ? (
        <Line icon="repeat" muted>
          {t('calendar.ref.oneOfSeries')}
        </Line>
      ) : null}
      {moved ? <Line icon="calendar-clock">{moved}</Line> : null}
      {event.status === 'cancelled' ? (
        <p class="text-fg-error flex items-center gap-2">
          <Icon name="ban" size={16} />
          {t('calendar.card.cancelled')}
        </p>
      ) : null}
      {place ? <Line icon="map-pin">{place}</Line> : null}
      <People people={people} compact={compact} />
      {description ? <Description event={event} text={description} /> : null}
      <Answer detail={detail} />
    </>
  );
}

function SharedBody({ item, detail, compact }: Readonly<{ item: ResolvedRef; detail: Shared; compact: boolean }>) {
  const { snapshot, span } = detail;
  const people = Array.isArray(snapshot.attendees) ? snapshot.attendees.map(personOf) : [];
  const moved = typeof snapshot.movedFrom === 'string' && snapshot.movedFrom !== snapshot.start ? movedText(snapshot.movedFrom, span?.allDay ?? false) : null;
  const description = compact ? '' : (snapshot.description ?? '').trim();
  return (
    <>
      {span ? <When span={span} eventZone={snapshot.timeZone ?? ''} /> : null}
      {moved ? <Line icon="calendar-clock">{moved}</Line> : null}
      {snapshot.location ? <Line icon="map-pin">{snapshot.location}</Line> : null}
      <People people={people} compact={compact} />
      {description ? <PlainDescription text={description} class="cal-card-description" /> : null}
      <Line icon="eye" muted>
        {item.owner ? t('calendar.ref.copyFrom', { name: item.owner }) : t('calendar.ref.copy')}
      </Line>
    </>
  );
}

/** What the peek and the large view show. */
function EventDetail({ item, compact }: Readonly<{ item: ResolvedRef; compact: boolean }>) {
  registerCalendarIcons();
  const detail = useDetail(item);
  let body: ComponentChildren;
  if (detail.state === 'loading') body = <Skeleton lines={3} />;
  else if (detail.state === 'missing') body = <Line icon="calendar-x">{t('calendar.ref.gone')}</Line>;
  else if (detail.state === 'failed') body = <Line icon="circle-alert">{t('calendar.ref.failed')}</Line>;
  else if (detail.state === 'own') body = <OwnBody item={item} detail={detail} compact={compact} />;
  else body = <SharedBody item={item} detail={detail} compact={compact} />;
  return (
    <div class="cal-ref flex flex-col gap-2 text-sm" data-state={detail.state} aria-busy={detail.state === 'loading'}>
      {body}
    </div>
  );
}

export default function EventPeek({ item, compact = true }: RefPeekProps) {
  return <EventDetail item={item} compact={compact} />;
}

export function EventView({ item }: RefViewProps) {
  return <EventDetail item={item} compact={false} />;
}
