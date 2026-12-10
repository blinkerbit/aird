// When a page can be booked: hours for each day of the week, in the page's
// time zone, and dates that differ (a day off, shorter hours).
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { BookingPage } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import { Button, IconButton } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Check } from '@kit/field';
import { MenuButton } from '@kit/menu';
import { toast } from '@kit/toast';
import { formatDate, formatLocale, todayIn, toISODate, weekStartFor } from '@lib/time';
import { t } from '@shell';
import * as api from './api';
import { DAYS, type Day } from './api';
import {
  type AvailabilityDraft,
  availabilityChanged,
  availabilityDraft,
  availabilityInput,
  availabilityProblems,
  DEFAULT_HOURS,
  daysFrom,
  type ExceptionDraft,
  type IntervalDraft,
  intervalDraft,
  MAX_INTERVALS,
  newKey,
} from './availability';
import { dateLabel } from './format';
import { Block } from './parts';
import { putPage, refreshPage } from './store';
import { ZoneField } from './ZoneField';

const PROBLEM_KEY = {
  missing: 'booking.hours.missing',
  order: 'booking.hours.order',
  overlap: 'booking.hours.overlap',
  tooMany: 'booking.hours.tooMany',
} as const;

/** "Monday": 1 Jan 2024 was a Monday. */
function dayName(day: Day, style: 'long' | 'short' = 'long'): string {
  return formatDate({ year: 2024, month: 1, day: 1 + DAYS.indexOf(day) }, { weekday: style });
}

const WEEKDAYS: readonly Day[] = ['mon', 'tue', 'wed', 'thu', 'fri'];

function Intervals({ name, intervals, onIntervals, disabled }: Readonly<{ name: string; intervals: readonly IntervalDraft[]; onIntervals: (intervals: IntervalDraft[]) => void; disabled: boolean }>) {
  const set = (index: number, patch: Partial<IntervalDraft>) => onIntervals(intervals.map((interval, at) => (at === index ? { ...interval, ...patch } : interval)));
  return (
    <ul class="booking-intervals">
      {intervals.map((interval, index) => (
        <li key={interval.key} class="booking-interval">
          <TimeField label={t('booking.hours.from', { name })} hideLabel size="sm" step={15} value={interval.start} onValue={(start) => set(index, { start })} />
          <span aria-hidden="true" class="text-fg-muted">
            –
          </span>
          <TimeField label={t('booking.hours.until', { name })} hideLabel size="sm" step={15} durationFrom={interval.start} value={interval.end} onValue={(end) => set(index, { end })} />
          <IconButton
            icon="x"
            label={t('booking.hours.remove', { name, number: index + 1 })}
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onIntervals(intervals.filter((_, at) => at !== index))}
          />
        </li>
      ))}
    </ul>
  );
}

export function AvailabilityEditor({ page, online }: Readonly<{ page: BookingPage; online: boolean }>) {
  const [draft, setDraft] = useState<AvailabilityDraft>(() => availabilityDraft(page));
  const [addKey, setAddKey] = useState(0);
  const dirty = availabilityChanged(draft, page);
  const problems = useMemo(() => availabilityProblems(draft), [draft]);
  const order = useMemo(() => daysFrom(weekStartFor(formatLocale())), []);
  useEffect(() => {
    if (!dirty) setDraft(availabilityDraft(page));
  }, [page]);

  const setDay = (day: Day, intervals: IntervalDraft[]) => setDraft((before) => ({ ...before, weekly: { ...before.weekly, [day]: intervals } }));
  const copyDay = (from: Day, to: readonly Day[]) =>
    setDraft((before) => {
      const weekly = { ...before.weekly };
      for (const day of to) if (day !== from) weekly[day] = before.weekly[from].map((interval) => ({ ...interval, key: newKey() }));
      return { ...before, weekly };
    });
  const setException = (key: string, intervals: IntervalDraft[]) =>
    setDraft((before) => ({ ...before, exceptions: before.exceptions.map((exception) => (exception.key === key ? { ...exception, intervals } : exception)) }));
  const addException = (date: string) => {
    setAddKey((key) => key + 1);
    if (draft.exceptions.some((exception) => exception.date === date)) {
      toast({ message: t('booking.hours.dateThere', { date: dateLabel(date) }) });
      return;
    }
    const added: ExceptionDraft = { key: newKey(), date, intervals: [] };
    setDraft((before) => ({ ...before, exceptions: [...before.exceptions, added].sort((a, b) => a.date.localeCompare(b.date)) }));
  };

  const save = async () => {
    if (problems.size) {
      toast({ message: t('booking.hours.fixFirst'), tone: 'error' });
      throw new Error('invalid');
    }
    try {
      putPage(await api.updatePage(page.id, { ...availabilityInput(draft), version: page.version }));
      toast({ message: t('booking.hours.saved'), tone: 'success' });
    } catch (error) {
      if (isEngineError(error, 'conflict') && error.message === 'version') {
        await refreshPage(page.id);
        toast({ message: t('booking.error.changedElsewhere'), tone: 'warning' });
      } else {
        toast({ message: t('booking.error.saveFailed'), tone: 'error' });
      }
      throw error;
    }
  };

  const today = todayIn(draft.timeZone);
  const disabled = !online;
  return (
    // Read-only while offline: a disabled fieldset turns off every control in it.
    <fieldset class="booking-editor booking-fieldset" disabled={disabled}>
      <legend class="sr-only">{t('booking.page.hoursTab')}</legend>
      <ZoneField
        label={t('booking.hours.timeZone')}
        value={draft.timeZone}
        onValue={(timeZone) => setDraft((before) => ({ ...before, timeZone }))}
        hint={t('booking.hours.timeZoneHint')}
        disabled={disabled}
      />
      <Block title={t('booking.hours.weekly')} description={t('booking.hours.weeklyBody')}>
        <ul class="booking-week">
          {order.map((day) => {
            const name = dayName(day);
            const intervals = draft.weekly[day];
            const problem = problems.get(day);
            return (
              <li key={day} class="booking-day" data-off={intervals.length ? undefined : ''}>
                <Check
                  variant="switch"
                  size="sm"
                  label={name}
                  checked={intervals.length > 0}
                  disabled={disabled}
                  onChange={(on) => setDay(day, on ? [intervalDraft(DEFAULT_HOURS)] : [])}
                  class="booking-day-name"
                />
                <div class="booking-day-hours">
                  {intervals.length ? (
                    <Intervals name={name} intervals={intervals} onIntervals={(next) => setDay(day, next)} disabled={disabled} />
                  ) : (
                    <p class="booking-day-off text-fg-muted">{t('booking.hours.unavailable')}</p>
                  )}
                  {problem ? (
                    <p class="booking-problem text-fg-error" role="alert">
                      {t(PROBLEM_KEY[problem])}
                    </p>
                  ) : null}
                </div>
                <div class="booking-day-tools">
                  <IconButton
                    icon="plus"
                    label={t('booking.hours.add', { name })}
                    size="sm"
                    variant="ghost"
                    disabled={disabled || intervals.length >= MAX_INTERVALS}
                    onClick={() => {
                      const last = intervals[intervals.length - 1];
                      const start = last?.end ?? { hour: 9, minute: 0 };
                      const end = { hour: Math.min(start.hour + 1, 23), minute: start.minute };
                      setDay(day, [...intervals, { key: newKey(), start, end }]);
                    }}
                  />
                  <MenuButton
                    label={t('booking.hours.copy', { name })}
                    icon="copy"
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    entries={[
                      { id: 'weekdays', label: t('booking.hours.copyWeekdays'), run: () => copyDay(day, WEEKDAYS) },
                      { id: 'all', label: t('booking.hours.copyAll'), run: () => copyDay(day, DAYS) },
                    ]}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </Block>

      <Block title={t('booking.hours.exceptions')} description={t('booking.hours.exceptionsBody')}>
        {draft.exceptions.length ? (
          <ul class="booking-week">
            {draft.exceptions.map((exception) => {
              const name = dateLabel(exception.date);
              const problem = problems.get(exception.key);
              const past = exception.date < toISODate(today);
              return (
                <li key={exception.key} class="booking-day" data-off={exception.intervals.length ? undefined : ''}>
                  <Check
                    variant="switch"
                    size="sm"
                    label={name}
                    description={exception.intervals.length ? t('booking.hours.openThatDay') : t('booking.hours.offThatDay')}
                    checked={exception.intervals.length > 0}
                    disabled={disabled}
                    onChange={(on) => setException(exception.key, on ? [intervalDraft(DEFAULT_HOURS)] : [])}
                    class="booking-day-name"
                  />
                  <div class="booking-day-hours">
                    {exception.intervals.length ? (
                      <Intervals name={name} intervals={exception.intervals} onIntervals={(next) => setException(exception.key, next)} disabled={disabled} />
                    ) : (
                      <p class="booking-day-off text-fg-muted">{t('booking.hours.unavailable')}</p>
                    )}
                    {past ? <p class="text-xs text-fg-muted">{t('booking.hours.past')}</p> : null}
                    {problem ? (
                      <p class="booking-problem text-fg-error" role="alert">
                        {t(PROBLEM_KEY[problem])}
                      </p>
                    ) : null}
                  </div>
                  <div class="booking-day-tools">
                    {exception.intervals.length ? (
                      <IconButton
                        icon="plus"
                        label={t('booking.hours.add', { name })}
                        size="sm"
                        variant="ghost"
                        disabled={disabled || exception.intervals.length >= MAX_INTERVALS}
                        onClick={() => setException(exception.key, [...exception.intervals, intervalDraft({ start: '18:00', end: '19:00' })])}
                      />
                    ) : null}
                    <IconButton
                      icon="trash"
                      label={t('booking.hours.removeDate', { date: name })}
                      size="sm"
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => setDraft((before) => ({ ...before, exceptions: before.exceptions.filter((item) => item.key !== exception.key) }))}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p class="text-sm text-fg-muted">{t('booking.hours.noExceptions')}</p>
        )}
        <DateField
          key={addKey}
          label={t('booking.hours.addDate')}
          value={null}
          min={today}
          onValue={(date) => {
            if (date) addException(toISODate(date));
          }}
          hint={t('booking.hours.addDateHint')}
          size="sm"
        />
      </Block>

      <div class="booking-savebar">
        <Button variant="ghost" disabled={!dirty} onClick={() => setDraft(availabilityDraft(page))}>
          {t('booking.discard')}
        </Button>
        <Button variant="primary" icon="check" disabled={!dirty || disabled} onClick={save}>
          {t('booking.hours.save')}
        </Button>
      </div>
    </fieldset>
  );
}
