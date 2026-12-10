// The scheduling grid: one row per person across the day, busy time shaded,
// time outside working hours greyed, the meeting's time outlined; and
// "Suggest times": the first five slots when everyone is free.
import { useMemo, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { addDays, formatter, toInstant, zonedParts } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { timeRange } from '../format';
import type { BusyBlock, Interval, WorkHours } from '../model/freebusy';
import { suggestTimes } from '../model/freebusy';
import { DAY_MS, MINUTE_MS } from '../model/time';

export interface PersonBusy {
  readonly address: string;
  readonly name: string;
  /** null: not known (their free/busy isn't shared with me). */
  readonly busy: readonly BusyBlock[] | null;
}

export interface FreeBusyProps {
  readonly people: readonly PersonBusy[];
  readonly start: number;
  readonly end: number;
  readonly zone: string;
  readonly locale: string;
  readonly hours: WorkHours;
  readonly onPick: (start: number) => void;
}

const FIRST_HOUR = 7;
const LAST_HOUR = 21;

function blockTitle(block: BusyBlock, zone: string, locale: string): string {
  const range = timeRange(block.start, block.end, zone, locale);
  return block.title ? `${range} · ${block.title}` : range;
}

function availabilityText(known: boolean, free: boolean): string {
  if (!known) return t('calendar.fb.unknown');
  return free ? t('calendar.fb.free') : t('calendar.fb.busy');
}

export function FreeBusy({ people, start, end, zone, locale, hours, onPick }: Readonly<FreeBusyProps>) {
  const [day, setDay] = useState<PlainDate>(() => zonedParts(start, zone).date);
  const [suggested, setSuggested] = useState<number[] | null>(null);
  const from = toInstant(day, { hour: FIRST_HOUR, minute: 0 }, zone);
  const to = toInstant(day, { hour: LAST_HOUR, minute: 0 }, zone);
  const span = to - from;
  const length = Math.max(15 * MINUTE_MS, end - start);
  const known = people.filter((person) => person.busy !== null);
  const unknown = people.length - known.length;
  const pos = (ms: number) => `${Math.max(0, Math.min(100, ((ms - from) / span) * 100))}%`;
  const width = (a: number, b: number) => `${Math.max(0, ((Math.min(b, to) - Math.max(a, from)) / span) * 100)}%`;
  const hourLabel = formatter(locale, { hour: 'numeric', timeZone: zone });
  const workBlocks = useMemo((): Interval[] => {
    const open = toInstant(day, { hour: Math.floor(hours.start / 60), minute: hours.start % 60 }, zone);
    const close = toInstant(day, { hour: Math.floor(hours.end / 60) % 24, minute: hours.end % 60 }, zone);
    return [{ start: from, end: open }, { start: close, end: to }];
  }, [day, hours, zone, from, to]);
  const weekdayWorks = hours.days.includes(new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay());

  return (
    <div class="cal-fb flex flex-col gap-2">
      <div class="flex items-center gap-1">
        <IconButton icon="chevron-left" size="sm" variant="ghost" label={t('calendar.fb.prevDay')} onClick={() => setDay(addDays(day, -1))} />
        <span class="min-w-0 flex-1 text-center text-sm font-medium">
          {formatter(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(Date.UTC(day.year, day.month - 1, day.day, 12))}
        </span>
        <IconButton icon="chevron-right" size="sm" variant="ghost" label={t('calendar.fb.nextDay')} onClick={() => setDay(addDays(day, 1))} />
      </div>
      <div class="cal-fb-grid" role="table" aria-label={t('calendar.fb.title')}>
        <div class="cal-fb-row cal-fb-hours" role="row" aria-hidden="true">
          <span class="cal-fb-name" />
          <span class="cal-fb-track">
            {Array.from({ length: LAST_HOUR - FIRST_HOUR }, (_, index) => FIRST_HOUR + index).map((hour) => (
              <span key={hour} class="cal-fb-hour" style={{ insetInlineStart: pos(toInstant(day, { hour, minute: 0 }, zone)) }}>
                {hourLabel.format(toInstant(day, { hour, minute: 0 }, zone))}
              </span>
            ))}
          </span>
        </div>
        {people.map((person) => {
          const blocks = (person.busy ?? []).filter((block) => block.end > from && block.start < to);
          const free = person.busy !== null && !blocks.some((block) => block.start < end && block.end > start);
          return (
            <div key={person.address} class="cal-fb-row" role="row">
              <span class="cal-fb-name" role="rowheader" title={person.address}>
                {person.name || person.address}
              </span>
              <span class="cal-fb-track" role="cell" data-unknown={person.busy === null ? '' : undefined}>
                {weekdayWorks ? (
                  workBlocks.map((block) => <span key={block.start} class="cal-fb-off" style={{ insetInlineStart: pos(block.start), width: width(block.start, block.end) }} />)
                ) : (
                  <span class="cal-fb-off" style={{ insetInlineStart: '0%', width: '100%' }} />
                )}
                {blocks.map((block) => (
                  <span
                    key={`${block.start}-${block.end}`}
                    class="cal-fb-busy"
                    data-kind={block.kind}
                    style={{ insetInlineStart: pos(block.start), width: width(block.start, block.end) }}
                    title={blockTitle(block, zone, locale)}
                  />
                ))}
                <span class="cal-fb-meeting" style={{ insetInlineStart: pos(start), width: width(start, start + length) }} />
                <span class="sr-only">
                  {availabilityText(person.busy !== null, free)}
                </span>
              </span>
            </div>
          );
        })}
      </div>
      {unknown > 0 ? <p class="text-fg-muted text-xs">{t('calendar.fb.unknownNote', { n: unknown })}</p> : null}
      <div class="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="soft"
          icon="sparkles"
          onClick={() =>
            setSuggested(
              suggestTimes({
                busy: known.map((person) => person.busy ?? []),
                durationMinutes: Math.round(length / MINUTE_MS),
                from: Math.max(Date.now(), toInstant(day, { hour: 0, minute: 0 }, zone)),
                days: 14,
                zone,
                hours,
              }),
            )
          }
        >
          {t('calendar.fb.suggest')}
        </Button>
        {suggested?.length === 0 ? <span class="text-fg-muted text-sm">{t('calendar.fb.noSuggestions')}</span> : null}
        {suggested?.map((at) => (
          <Chip
            key={at}
            size="sm"
            icon="clock"
            label={formatter(locale, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: zone }).format(at)}
            onClick={() => {
              onPick(at);
              setDay(zonedParts(at, zone).date);
            }}
          />
        ))}
      </div>
    </div>
  );
}

/** Working hours from Stalwart's calendar settings (or 9–5 on work days). */
export function workHoursOf(settings: unknown, workDays: readonly number[]): WorkHours {
  const value = settings as { workingHours?: { enable?: boolean; slots?: Record<string, { days?: Record<string, boolean>; start?: string; end?: string }> } } | null;
  const slot = value?.workingHours?.enable ? Object.values(value.workingHours.slots ?? {})[0] : undefined;
  if (!slot?.start || !slot.end) return { start: 9 * 60, end: 17 * 60, days: workDays };
  const minutes = (text: string) => {
    const [h, m] = text.split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const days = names.flatMap((name, index) => (slot.days?.[name] ? [index] : []));
  return { start: minutes(slot.start), end: minutes(slot.end), days: days.length ? days : workDays };
}

export const FREEBUSY_HORIZON_MS = 14 * DAY_MS;
