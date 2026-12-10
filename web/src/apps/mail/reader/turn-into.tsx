// "Turn into an event": a calendar event made from any message, with its
// subject as the title, a time to pick, and a note that links back to the
// message. Loaded only when asked for.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { Check, Select, TextArea, TextField } from '@kit/field';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { addDays, compareTimes, localTimeZone, minutesOf, timeFromMinutes, todayIn, toISODate, toISOTime, zonedParts, type PlainDate, type PlainTime } from '@lib/time';
import type { Email } from '../data/types';
import { addressLabel } from '../list/MailRow';
import { messageUrl } from '../state/route';
import { ask } from '../pickers/host';
import { calendarAccount, createEvent, removeEvent, writableCalendars, type CalendarInfo } from './calendar';
import { durationText } from './ics';

interface Draft {
  readonly title: string;
  readonly date: PlainDate | null;
  readonly start: PlainTime | null;
  readonly end: PlainTime | null;
  readonly allDay: boolean;
  readonly calendar: string;
  readonly notes: string;
}

/** The next whole hour from now, in the person's zone. */
function nextHour(now = Date.now()): { date: PlainDate; time: PlainTime } {
  const zone = localTimeZone();
  const { date, time } = zonedParts(now, zone);
  return time.hour >= 23 ? { date: addDays(date, 1), time: { hour: 9, minute: 0 } } : { date, time: { hour: time.hour + 1, minute: 0 } };
}

/** The JSCalendar event the dialog makes. */
export function eventFrom(draft: Draft, zone: string): Record<string, unknown> {
  const date = draft.date ?? todayIn(zone);
  const base = { '@type': 'Event', uid: `aird-mail-${crypto.randomUUID()}`, title: draft.title.trim(), ...(draft.notes.trim() ? { description: draft.notes.trim() } : {}) };
  if (draft.allDay || !draft.start) return { ...base, start: `${toISODate(date)}T00:00:00`, showWithoutTime: true, timeZone: null, duration: 'P1D' };
  const end = draft.end && compareTimes(draft.end, draft.start) > 0 ? draft.end : timeFromMinutes(Math.min(minutesOf(draft.start) + 60, 23 * 60 + 59));
  return { ...base, start: `${toISODate(date)}T${toISOTime(draft.start)}:00`, timeZone: zone, duration: durationText(minutesOf(end) - minutesOf(draft.start), false) };
}

function notesFor(account: string, email: Email): string {
  const link = `${location.origin}${messageUrl(account, email.id)}`;
  return t('mail.turnInto.notes', { sender: addressLabel(email.from?.[0]), subject: email.subject ?? '', link });
}

function EventDialog({ account, email, onDone }: Readonly<{ account: string; email: Email; onDone: (made: boolean | null) => void }>) {
  const start = nextHour();
  const [draft, setDraft] = useState<Draft>({ title: email.subject ?? '', date: start.date, start: start.time, end: timeFromMinutes(Math.min(minutesOf(start.time) + 60, 23 * 60 + 59)), allDay: false, calendar: '', notes: notesFor(account, email) });
  const [calendars, setCalendars] = useState<readonly CalendarInfo[] | null>(null);
  const [failed, setFailed] = useState(false);
  const calendarAt = calendarAccount();
  const patch = (change: Partial<Draft>) => setDraft((old) => ({ ...old, ...change }));

  useEffect(() => {
    if (!calendarAt) return;
    writableCalendars(calendarAt).then(
      (list) => {
        setCalendars(list);
        setDraft((old) => ({ ...old, calendar: old.calendar || list[0]?.id || '' }));
      },
      () => setFailed(true),
    );
  }, [calendarAt]);

  const save = async () => {
    if (!calendarAt) return;
    const event = eventFrom(draft, localTimeZone());
    const id = await createEvent(calendarAt, event, draft.calendar || undefined);
    toast({ message: t('mail.calendar.added', { title: draft.title.trim() }), tone: 'success', undo: () => removeEvent(calendarAt, id) });
    onDone(true);
  };

  const none = !calendarAt || failed || (calendars !== null && !calendars.length);
  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={t('mail.turnInto.eventTitle')}
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('mail.turnInto.cancel')}
          </Button>
          <Button variant="primary" icon="calendar-plus" disabled={none || !draft.title.trim() || !draft.date} onClick={save}>
            {t('mail.turnInto.save')}
          </Button>
        </>
      }
    >
      <div class="mail-turn-into">
        {none ? <p class="mail-settings-warning">{t('mail.calendar.none')}</p> : null}
        <TextField label={t('mail.turnInto.name')} value={draft.title} onValue={(title) => patch({ title })} />
        <DateField label={t('mail.turnInto.date')} value={draft.date} onValue={(date) => patch({ date })} />
        <Check label={t('mail.turnInto.allDay')} checked={draft.allDay} onChange={(allDay) => patch({ allDay })} />
        {draft.allDay ? null : (
          <div class="mail-turn-into-times">
            <TimeField label={t('mail.turnInto.start')} value={draft.start} onValue={(time) => patch({ start: time })} />
            <TimeField label={t('mail.turnInto.end')} value={draft.end} durationFrom={draft.start} onValue={(time) => patch({ end: time })} />
          </div>
        )}
        {calendars && calendars.length > 1 ? (
          <Select label={t('mail.turnInto.calendar')} options={calendars.map((item) => ({ value: item.id, label: item.name || item.id }))} value={draft.calendar} onChange={(calendar) => patch({ calendar })} />
        ) : null}
        <TextArea label={t('mail.turnInto.notesLabel')} value={draft.notes} maxRows={6} onValue={(notes) => patch({ notes })} />
      </div>
    </Dialog>
  );
}

/** Ask for the event's details and add it to the calendar. */
export async function turnIntoEvent(account: string, email: Email): Promise<void> {
  await ask<boolean>((done) => <EventDialog account={account} email={email} onDone={done} />);
}
