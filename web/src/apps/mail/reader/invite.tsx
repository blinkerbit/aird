// An invitation in a message (a text/calendar part or an .ics file), as a
// card: what, when, where and who asked, and "Add to calendar". Stalwart
// adds invitations by itself only from local senders and people in the
// person's contacts, so for everyone else this is how they get in. A changed
// invitation updates the copy in the calendar; a cancelled one can be removed.
// Loaded only for messages with a calendar part.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { RichText } from '@kit/rich-text';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { formatDate, formatInstant, localTimeZone } from '@lib/time';
import type { EmailBodyPart } from '../data/types';
import { addOrUpdate, calendarAccount, findEvent, removeEvent, type FoundEvent } from './calendar';
import { instantOf, parseIcs, toJsCalendar, type IcsCalendar, type IcsEvent } from './ics';

/** Bigger calendar files are not read on the page. */
const MAX_ICS = 512_000;

/** A calendar part or file worth reading. */
export function isCalendarPart(part: EmailBodyPart): boolean {
  const type = (part.type ?? '').toLowerCase();
  return !!part.blobId && (part.size ?? 0) <= MAX_ICS && (type === 'text/calendar' || type === 'application/ics' || /\.ics$/i.test(part.name ?? ''));
}

export async function readCalendarPart(account: string, part: EmailBodyPart): Promise<IcsCalendar> {
  const blob = await getEngine().download(account, part.blobId ?? '', part.name ?? 'invite.ics', 'text/calendar');
  return parseIcs(await blob.slice(0, MAX_ICS).text());
}

/** When, in the person's own time zone: "Thu, 10 Dec 2026, 10:00 – 11:00". */
export function whenText(event: IcsEvent, zone = localTimeZone()): string {
  if (event.allDay) {
    const start = formatDate(event.start.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    if (!event.end) return start;
    // DTEND of an all-day event is the day after the last one.
    const lastMs = Date.UTC(event.end.date.year, event.end.date.month - 1, event.end.date.day) - 86_400_000;
    const last = new Date(lastMs);
    const lastDate = { year: last.getUTCFullYear(), month: last.getUTCMonth() + 1, day: last.getUTCDate() };
    const same = lastDate.year === event.start.date.year && lastDate.month === event.start.date.month && lastDate.day === event.start.date.day;
    const startMs = Date.UTC(event.start.date.year, event.start.date.month - 1, event.start.date.day);
    return same || lastMs < startMs ? start : `${start} – ${formatDate(lastDate, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}`;
  }
  const start = instantOf(event.start, zone);
  const from = formatInstant(start, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }, zone);
  if (!event.end) return from;
  const end = instantOf(event.end, zone);
  const sameDay = formatInstant(start, { dateStyle: 'short' }, zone) === formatInstant(end, { dateStyle: 'short' }, zone);
  const to = formatInstant(end, sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }, zone);
  return end > start ? `${from} – ${to}` : from;
}

/** The event's notes: the organiser's formatted text (short, cleaned by the kit), or plain text. */
function Description({ event }: Readonly<{ event: IcsEvent }>) {
  if (event.descriptionHtml) return <RichText html={event.descriptionHtml} class="mail-invite-description" />;
  return event.description ? <p class="mail-invite-description">{event.description}</p> : null;
}

type Stage = { readonly kind: 'loading' } | { readonly kind: 'none' } | { readonly kind: 'ready'; readonly calendar: IcsCalendar; readonly event: IcsEvent; readonly uid: string; readonly found: FoundEvent | null };

/** The event's UID, or one made from the file (so adding it twice finds the first). */
const uidOf = (event: IcsEvent, part: EmailBodyPart) => event.uid || `aird-mail-${part.blobId ?? ''}`;

/** What the invitation is: an invitation, a change, a cancellation, an answer, or just an event. */
function headline(method: string, event: IcsEvent): string {
  if (method === 'CANCEL' || event.status === 'CANCELLED') return t('mail.invite.cancelled');
  if (method === 'REPLY') {
    const who = event.attendees.find((person) => person.status);
    if (!who) return t('mail.invite.reply');
    const name = who.name || who.email;
    if (who.status === 'ACCEPTED') return t('mail.invite.accepted', { name });
    if (who.status === 'DECLINED') return t('mail.invite.declined', { name });
    if (who.status === 'TENTATIVE') return t('mail.invite.tentative', { name });
    return t('mail.invite.reply');
  }
  if (method === 'REQUEST') return event.sequence > 0 ? t('mail.invite.changed') : t('mail.invite.invitation');
  return t('mail.invite.event');
}

function Actions({ stage, onFound }: Readonly<{ stage: Extract<Stage, { kind: 'ready' }>; onFound: (found: FoundEvent | null) => void }>) {
  const { calendar, event, found, uid } = stage;
  const account = calendarAccount();
  if (!account || calendar.method === 'REPLY') return null;
  const title = event.title || t('mail.invite.untitled');
  if (calendar.method === 'CANCEL' || event.status === 'CANCELLED') {
    if (!found) return <span class="mail-invite-state">{t('mail.invite.notInCalendar')}</span>;
    return (
      <Button
        size="sm"
        variant="soft"
        icon="calendar-x"
        onClick={async () => {
          await removeEvent(account, found.id);
          onFound(null);
          toast({ message: t('mail.calendar.removed', { title }), tone: 'success' });
        }}
      >
        {t('mail.invite.remove')}
      </Button>
    );
  }
  const add = async () => {
    await addOrUpdate({ ...toJsCalendar(event, localTimeZone()), uid }, title);
    onFound(await findEvent(account, uid));
  };
  if (found && found.sequence >= event.sequence) {
    return (
      <span class="mail-invite-state">
        <Icon name="calendar-check" size={16} /> {t('mail.invite.inCalendar')}
      </span>
    );
  }
  return (
    <Button size="sm" variant="primary" icon={found ? 'refresh-cw' : 'calendar-plus'} onClick={add}>
      {found ? t('mail.invite.update') : t('mail.invite.add')}
    </Button>
  );
}

/** The invitation card for one calendar part. */
export function InviteCard({ account, part }: Readonly<{ account: string; part: EmailBodyPart }>) {
  const [stage, setStage] = useState<Stage>({ kind: 'loading' });
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const calendar = await readCalendarPart(account, part);
        const event = calendar.events[0];
        if (!event) {
          if (live) setStage({ kind: 'none' });
          return;
        }
        const where = calendarAccount();
        const uid = uidOf(event, part);
        const found = where ? await findEvent(where, uid).catch(() => null) : null;
        if (live) setStage({ kind: 'ready', calendar, event, uid, found });
      } catch {
        if (live) setStage({ kind: 'none' });
      }
    })();
    return () => {
      live = false;
    };
  }, [account, part.blobId]);
  if (stage.kind !== 'ready') return null;
  const { event, calendar } = stage;
  const organizer = event.organizer ? event.organizer.name || event.organizer.email : null;
  return (
    <section class="mail-invite" aria-label={t('mail.invite.label')} data-method={calendar.method.toLowerCase() || 'event'}>
      <Icon name="calendar-days" size={20} class="mail-invite-icon" />
      <div class="mail-invite-text">
        <p class="mail-invite-kind">{headline(calendar.method, event)}</p>
        <p class="mail-invite-title">{event.title || t('mail.invite.untitled')}</p>
        <p class="mail-invite-line">
          <Icon name="clock" size={14} /> {whenText(event)}
          {event.rrule ? <span class="text-fg-muted"> · {t('mail.invite.repeats')}</span> : null}
        </p>
        {event.location ? (
          <p class="mail-invite-line">
            <Icon name="map-pin" size={14} /> {event.location}
          </p>
        ) : null}
        {organizer ? (
          <p class="mail-invite-line text-fg-muted">
            <Icon name="user" size={14} /> {t('mail.invite.organizer', { name: organizer })}
          </p>
        ) : null}
        <Description event={event} />
      </div>
      <div class="mail-invite-actions">
        <Actions stage={stage} onFound={(found) => setStage({ ...stage, found })} />
      </div>
    </section>
  );
}

/** "Add to calendar" from an .ics attachment's menu. */
export async function addCalendarFile(account: string, part: EmailBodyPart): Promise<void> {
  const calendar = await readCalendarPart(account, part);
  const event = calendar.events[0];
  if (!event) throw new Error(t('mail.invite.empty'));
  await addOrUpdate({ ...toJsCalendar(event, localTimeZone()), uid: uidOf(event, part) }, event.title || t('mail.invite.untitled'));
}
