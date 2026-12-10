// Pick a day on the month, then a free start time, shown in the guest's time
// zone. Times load a month at a time; days with free times carry a dot, and the
// first of them opens by itself.
import { useEffect, useState } from 'preact/hooks';
import type { BookingSlots } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { MonthGrid } from '@kit/datetime';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import { addMonths, compareDates, formatDate, fromISODate, type PlainDate, todayIn, toISODate, zonedParts } from '@lib/time';
import type { SlotRange } from './api';
import { explain } from './errors';
import { dayText, timeText } from './format';
import { firstFreeDay, lastBookable, type MonthRef, monthRange, slotDays } from './slots';
import { ZonePicker } from './ZonePicker';

type Days = ReadonlyMap<string, readonly string[]>;

interface MonthSlots {
  readonly status: 'loading' | 'ready' | 'error';
  readonly days: Days;
  readonly error?: unknown;
  readonly retry: () => void;
}

export interface SlotPickerProps {
  zone: string;
  onZone: (zone: string) => void;
  load: (range: SlotRange) => Promise<BookingSlots>;
  /** How many days ahead can be booked; null when unknown. */
  horizonDays: number | null;
  /** Change it to load the times again (after one was taken). */
  generation: number;
  selected: string | null;
  onPick: (instant: string) => void;
  host: string;
}

const NONE: Days = new Map();

/** Free times for the days of `month` that can be booked, loaded as the month or zone changes. */
function useMonthSlots(month: MonthRef, zone: string, min: PlainDate, max: PlainDate | null, load: SlotPickerProps['load'], generation: number): MonthSlots {
  const [retries, setRetries] = useState(0);
  const range = monthRange(month, min, max);
  const key = range ? `${zone}|${toISODate(range.from)}|${toISODate(range.to)}|${generation}|${retries}` : `none|${month.year}-${month.month}`;
  const [state, setState] = useState<{ key: string; status: MonthSlots['status']; days: Days; error?: unknown } | null>(null);
  useEffect(() => {
    if (!range) {
      setState({ key, status: 'ready', days: NONE });
      return;
    }
    let live = true;
    setState({ key, status: 'loading', days: NONE });
    load({ from: toISODate(range.from), to: toISODate(range.to), tz: zone }).then(
      (reply) => {
        if (live) setState({ key, status: 'ready', days: slotDays(reply, zone) });
      },
      (error: unknown) => {
        if (live) setState({ key, status: 'error', days: NONE, error });
      },
    );
    return () => {
      live = false;
    };
  }, [key]);
  const retry = () => setRetries((count) => count + 1);
  if (state?.key !== key) return { status: 'loading', days: NONE, retry };
  return { status: state.status, days: state.days, error: state.error, retry };
}

interface TimesProps {
  slots: MonthSlots;
  day: PlainDate | null;
  zone: string;
  selected: string | null;
  onPick: (instant: string) => void;
  host: string;
  monthName: string;
  onNextMonth: (() => void) | null;
}

function Times({ slots, day, zone, selected, onPick, host, monthName, onNextMonth }: Readonly<TimesProps>) {
  if (slots.status === 'error') {
    return (
      <div class="bk-message bk-message-error" role="alert">
        <Icon name="circle-alert" size={18} />
        <div>
          <p>{explain(slots.error, host).message}</p>
          <Button size="sm" variant="soft" icon="refresh" class="mt-2" onClick={slots.retry}>
            {t('public-booking.retry')}
          </Button>
        </div>
      </div>
    );
  }
  const heading = <h2 class="bk-step-title">{day ? formatDate(day, { weekday: 'long', day: 'numeric', month: 'long' }) : t('public-booking.pick.time')}</h2>;
  if (slots.status === 'loading') {
    return (
      <>
        {heading}
        <div class="flex items-center gap-2 py-4 text-fg-muted">
          <Spinner size="sm" />
          <span>{t('public-booking.pick.loading')}</span>
        </div>
      </>
    );
  }
  const times = day ? (slots.days.get(toISODate(day)) ?? []) : [];
  if (!times.length) {
    const anyFree = [...slots.days.values()].some((list) => list.length);
    return (
      <>
        {heading}
        <div class="bk-message">
          <p>{anyFree ? t('public-booking.pick.noneThatDay') : t('public-booking.pick.noneThisMonth', { month: monthName })}</p>
          {!anyFree && onNextMonth ? (
            <Button size="sm" variant="soft" iconRight="chevron-right" class="mt-2" onClick={onNextMonth}>
              {t('public-booking.pick.nextMonth')}
            </Button>
          ) : null}
        </div>
      </>
    );
  }
  return (
    <>
      {heading}
      <ul class="bk-slot-list" aria-label={t('public-booking.pick.times')}>
        {times.map((instant) => {
          const ms = Date.parse(instant);
          return (
            <li key={instant}>
              <button
                type="button"
                class="bk-slot"
                aria-pressed={instant === selected}
                aria-label={t('public-booking.pick.at', { time: timeText(ms, zone), day: dayText(ms, zone) })}
                onClick={() => onPick(instant)}
              >
                {timeText(ms, zone)}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function SlotPicker({ zone, onZone, load, horizonDays, generation, selected, onPick, host }: Readonly<SlotPickerProps>) {
  const today = todayIn(zone);
  const max = horizonDays === null ? null : lastBookable(today, horizonDays);
  // Coming back from the form: the chosen time's day is open again.
  const chosenDay = selected ? zonedParts(Date.parse(selected), zone).date : null;
  const [month, setMonth] = useState<MonthRef>(() => chosenDay ?? today);
  const [day, setDay] = useState<PlainDate | null>(chosenDay);
  const slots = useMonthSlots(month, zone, today, max, load, generation);

  // Open the first day with free times when the chosen one has none.
  useEffect(() => {
    if (slots.status !== 'ready') return;
    if (day && slots.days.get(toISODate(day))?.length) return;
    const first = firstFreeDay(slots.days, today);
    setDay(first ? fromISODate(first) : null);
  }, [slots.status, slots.days]);

  const showMonth = (next: MonthRef) => {
    if (compareDates({ ...next, day: 1 }, { ...today, day: 1 }) < 0) return;
    setMonth({ year: next.year, month: next.month });
    setDay(null);
  };
  const following = addMonths({ ...month, day: 1 }, 1);
  const freeDays = [...slots.days.values()].filter((list) => list.length).length;
  const monthName = formatDate({ ...month, day: 1 }, { month: 'long', year: 'numeric' });

  return (
    <div class="bk-picker">
      <div class="bk-calendar" aria-busy={slots.status === 'loading'}>
        <h2 class="bk-step-title" tabIndex={-1}>
          {t('public-booking.pick.day')}
        </h2>
        <MonthGrid
          month={month}
          onMonthChange={showMonth}
          value={day}
          onSelect={setDay}
          today={today}
          min={today}
          max={max}
          marked={(date) => !!slots.days.get(toISODate(date))?.length}
        />
        <p class="sr-only" aria-live="polite">
          {slots.status === 'ready' ? t('public-booking.pick.daysFree', { count: freeDays, month: monthName }) : ''}
        </p>
        <ZonePicker zone={zone} onZone={onZone} />
      </div>
      <div class="bk-times" aria-live="polite">
        <Times
          slots={slots}
          day={day}
          zone={zone}
          selected={selected}
          onPick={onPick}
          host={host}
          monthName={monthName}
          onNextMonth={!max || compareDates(following, max) <= 0 ? () => showMonth(following) : null}
        />
      </div>
    </div>
  );
}
