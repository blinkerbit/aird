// Printing: a plain sheet (the days shown as a list, or one event's details)
// laid over the page only while the browser prints, so paper gets readable
// text instead of a squeezed grid.
import { createPortal } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { addDays } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { useCal } from './context';
import { longDay, spanText, timeRange } from './format';
import { isHtmlDescription, joinLink, placeName } from './model/links';
import { RichText } from '@kit/rich-text';
import { byDay, isoKey } from './model/occurrences';
import type { Occurrence } from './model/occurrences';
import type { CalendarEvent } from './model/types';
import { addressOf, guests } from './model/people';
import { rulesOf } from './model/recur';
import { describeRules } from './model/repeat';
import { dayStart } from './model/time';
import { statusText } from './pickers/GuestField';

export type PrintRequest =
  | { readonly kind: 'range'; readonly title: string; readonly days: readonly PlainDate[] }
  | { readonly kind: 'event'; readonly occurrence: Occurrence };

export function PrintSheet({ request, onDone }: Readonly<{ request: PrintRequest; onDone: () => void }>) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.add('cal-printing');
    const done = () => onDone();
    globalThis.addEventListener('afterprint', done);
    // Let the sheet paint first; print() blocks until the dialog closes in most browsers.
    const timer = setTimeout(() => {
      if (typeof globalThis.print === 'function') globalThis.print();
      else done();
    }, 60);
    return () => {
      clearTimeout(timer);
      root.classList.remove('cal-printing');
      globalThis.removeEventListener('afterprint', done);
    };
  }, []);
  return createPortal(<div class="cal-print">{request.kind === 'range' ? <RangeSheet title={request.title} days={request.days} /> : <EventSheet occurrence={request.occurrence} />}</div>, document.body);
}

function RangeSheet({ title, days }: Readonly<{ title: string; days: readonly PlainDate[] }>) {
  const cal = useCal();
  const first = days[0];
  const last = days[days.length - 1];
  const from = first ? dayStart(first, cal.zone) : 0;
  const to = last ? dayStart(addDays(last, 1), cal.zone) : 0;
  const shown = cal.occurrences.filter((occurrence) => occurrence.start < to && occurrence.end > from && occurrence.status !== 'cancelled');
  const grouped = byDay(shown, days, cal.zone);
  return (
    <>
      <h1>{title}</h1>
      {days.map((day) => {
        const list = grouped.get(isoKey(day)) ?? [];
        if (!list.length) return null;
        return (
          <section key={isoKey(day)}>
            <h2>{longDay(dayStart(day, cal.zone), cal.zone, cal.locale)}</h2>
            <table>
              <tbody>
                {list.map((occurrence) => (
                  <tr key={occurrence.key}>
                    <td class="cal-print-time">{occurrence.allDay ? t('calendar.allDay') : timeRange(occurrence.start, occurrence.end, cal.zone, cal.locale)}</td>
                    <td>
                      <strong>{occurrence.event.title || t('calendar.untitled')}</strong>
                      {placeName(occurrence.event) ? <span> · {placeName(occurrence.event)}</span> : null}
                      {cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`)?.name ? <span class="cal-print-muted"> · {cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`)?.name}</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
      {shown.length ? null : <p>{t('calendar.agenda.empty')}</p>}
    </>
  );
}

function EventSheet({ occurrence }: Readonly<{ occurrence: Occurrence }>) {
  const cal = useCal();
  const event = occurrence.event;
  const place = placeName(event);
  const join = joinLink(event);
  const people = guests(occurrence.base);
  const repeat = describeRules(rulesOf(occurrence.base), occurrence.base.start);
  return (
    <>
      <h1>{event.title || t('calendar.untitled')}</h1>
      <p>{spanText(occurrence, cal.zone, cal.locale)}</p>
      {repeat ? <p>{repeat}</p> : null}
      {place ? (
        <p>
          {t('calendar.card.where')}: {place}
        </p>
      ) : null}
      {join ? (
        <p>
          {t('calendar.card.join')}: {join}
        </p>
      ) : null}
      {people.length ? (
        <>
          <h2>{t('calendar.card.people')}</h2>
          <ul>
            {people.map((person) => (
              <li key={addressOf(person) ?? person.name}>
                {person.name || addressOf(person)} — {statusText(person.participationStatus ?? 'needs-action')}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <PrintNotes event={event} />
    </>
  );
}

/** An event's description: HTML ones (from Outlook and Google invites) through RichText. */
function PrintNotes({ event }: Readonly<{ event: CalendarEvent }>) {
  if (!event.description) return null;
  if (isHtmlDescription(event)) return <RichText html={event.description} class="cal-print-notes cal-rich" />;
  return <p class="cal-print-notes">{event.description}</p>;
}
