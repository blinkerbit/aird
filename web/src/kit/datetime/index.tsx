// Date and time fields that accept typed text ("tomorrow", "fri", "9 dec",
// "3pm") with a calendar or time list beside it. Native date inputs are banned
// in web/: they differ per browser and can't take typed shortcuts.
import type { TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { t } from '@lib/i18n';
import {
  addDays,
  addMonths,
  clampDate,
  compareDates,
  compareTimes,
  formatDate,
  formatDuration,
  formatLocale,
  formatTime,
  minutesOf,
  monthGrid,
  parseDate,
  parseTime,
  sameDate,
  startOfWeek,
  timeFromMinutes,
  todayIn,
  toISODate,
  toISOTime,
  weekStartFor,
  type PlainDate,
  type PlainTime,
} from '@lib/time';
import { cx } from '../cx';
import { describedBy, FieldFrame } from '../field';
import { Icon } from '../icons';
import { Popover } from '../popover';

export type { PlainDate, PlainTime } from '@lib/time';

interface MonthRef {
  year: number;
  month: number;
}

function outOfRange(date: PlainDate, min?: PlainDate | null, max?: PlainDate | null): boolean {
  return (!!min && compareDates(date, min) < 0) || (!!max && compareDates(date, max) > 0);
}

export interface MonthGridProps {
  /** The month shown. */
  month: MonthRef;
  onMonthChange: (month: MonthRef) => void;
  value: PlainDate | null;
  onSelect: (date: PlainDate) => void;
  today?: PlainDate;
  min?: PlainDate | null;
  max?: PlainDate | null;
  weekStart?: number;
  locale?: string;
  /** Days that get a dot (for example, days with events). */
  marked?: (date: PlainDate) => boolean;
  /** Focus the grid's current day when it mounts. */
  autoFocus?: boolean;
  class?: string;
}

/** A month of days as an ARIA grid: arrows move by day and week, PageUp/PageDown by month. */
export function MonthGrid(props: Readonly<MonthGridProps>) {
  const locale = props.locale ?? formatLocale();
  const weekStart = props.weekStart ?? weekStartFor(locale);
  const today = props.today ?? todayIn();
  const { month, onMonthChange, value, onSelect, min, max, marked, autoFocus, class: className } = props;
  const labelId = useId();
  const grid = useRef<HTMLTableElement>(null);
  const [focused, setFocused] = useState<PlainDate>(() => clampDate(value ?? today, min, max));
  const focusPending = useRef(!!autoFocus);
  const weeks = useMemo(() => monthGrid(month.year, month.month, weekStart), [month.year, month.month, weekStart]);
  const focusedIso = toISODate(focused);

  // Keep the focused day inside the shown month when the month is changed from outside.
  useEffect(() => {
    if (focused.year !== month.year || focused.month !== month.month) {
      setFocused(clampDate({ year: month.year, month: month.month, day: Math.min(focused.day, 28) }, min, max));
    }
  }, [month.year, month.month]);

  useLayoutEffect(() => {
    if (!focusPending.current) return;
    grid.current?.querySelector<HTMLElement>(`[data-date="${focusedIso}"]`)?.focus();
    focusPending.current = false;
  }, [focusedIso]);

  const moveTo = (date: PlainDate) => {
    const next = clampDate(date, min, max);
    focusPending.current = true;
    setFocused(next);
    if (next.year !== month.year || next.month !== month.month) onMonthChange({ year: next.year, month: next.month });
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLTableElement>) => {
    let next: PlainDate | null = null;
    switch (event.key) {
      case 'ArrowLeft':
        next = addDays(focused, -1);
        break;
      case 'ArrowRight':
        next = addDays(focused, 1);
        break;
      case 'ArrowUp':
        next = addDays(focused, -7);
        break;
      case 'ArrowDown':
        next = addDays(focused, 7);
        break;
      case 'Home':
        next = startOfWeek(focused, weekStart);
        break;
      case 'End':
        next = addDays(startOfWeek(focused, weekStart), 6);
        break;
      case 'PageUp':
        next = addMonths(focused, event.shiftKey ? -12 : -1);
        break;
      case 'PageDown':
        next = addMonths(focused, event.shiftKey ? 12 : 1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (!outOfRange(focused, min, max)) onSelect(focused);
        return;
      default:
        return;
    }
    event.preventDefault();
    moveTo(next);
  };

  const weekdayNames = (weeks[0] ?? []).map((day) => ({
    short: formatDate(day, { weekday: 'narrow' }, locale),
    long: formatDate(day, { weekday: 'long' }, locale),
  }));
  const title = formatDate({ ...month, day: 1 }, { month: 'long', year: 'numeric' }, locale);
  const step = (delta: number) => onMonthChange(addMonths({ ...month, day: 1 }, delta));

  return (
    <div class={cx('kit-month', className)}>
      <div class="kit-month-header">
        <button type="button" class="btn btn-ghost btn-sm btn-square" aria-label={t('core.date.previousMonth')} onClick={() => step(-1)}>
          <Icon name="chevron-left" size={16} />
        </button>
        <h3 id={labelId} class="kit-month-title" aria-live="polite">
          {title}
        </h3>
        <button type="button" class="btn btn-ghost btn-sm btn-square" aria-label={t('core.date.nextMonth')} onClick={() => step(1)}>
          <Icon name="chevron-right" size={16} />
        </button>
      </div>
      <table ref={grid} role="grid" aria-labelledby={labelId} class="kit-month-grid" onKeyDown={onKeyDown}>
        <thead>
          <tr>
            {weekdayNames.map((name) => (
              <th key={name.long} scope="col" abbr={name.long}>
                {name.short}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={toISODate(week[0] ?? today)}>
              {week.map((day) => {
                const iso = toISODate(day);
                const disabled = outOfRange(day, min, max);
                const selected = sameDate(day, value);
                const inMonth = day.month === month.month;
                return (
                  <td key={iso} role="gridcell" aria-selected={selected}>
                    <button
                      type="button"
                      tabIndex={iso === focusedIso ? 0 : -1}
                      data-date={iso}
                      class={cx('kit-day', !inMonth && 'kit-day-outside')}
                      data-today={sameDate(day, today) ? '' : undefined}
                      data-selected={selected ? '' : undefined}
                      aria-disabled={disabled ? 'true' : undefined}
                      aria-current={sameDate(day, today) ? 'date' : undefined}
                      aria-label={formatDate(day, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }, locale)}
                      onClick={() => {
                        if (disabled) return;
                        setFocused(day);
                        onSelect(day);
                      }}
                    >
                      {day.day}
                      {marked?.(day) ? <span class="kit-day-mark" aria-hidden="true" /> : null}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface DateFieldProps {
  label: string;
  hideLabel?: boolean;
  value: PlainDate | null;
  onValue: (date: PlainDate | null) => void;
  min?: PlainDate | null;
  max?: PlainDate | null;
  hint?: string;
  error?: string | null;
  required?: boolean;
  placeholder?: string;
  /** Which way ambiguous input leans ("fri", "3/1"): scheduling looks ahead, searching looks back. */
  prefer?: 'future' | 'past';
  size?: 'sm' | 'md';
  class?: string;
}

const LONG_DATE: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' };
const SHORTCUTS = [
  [0, 'core.date.today'],
  [1, 'core.date.tomorrow'],
  [7, 'core.date.inAWeek'],
] as const;

function rangeError(date: PlainDate | null, min: PlainDate | null | undefined, max: PlainDate | null | undefined, locale: string): string | null {
  if (date && min && compareDates(date, min) < 0) return t('core.date.notBefore', { date: formatDate(min, LONG_DATE, locale) });
  if (date && max && compareDates(date, max) > 0) return t('core.date.notAfter', { date: formatDate(max, LONG_DATE, locale) });
  return null;
}

/** A date typed as text ("tomorrow", "next fri", "9 dec") or picked from a calendar. */
export function DateField(props: Readonly<DateFieldProps>) {
  const { label, hideLabel, value, onValue, min, max, hint, error, required, placeholder, prefer = 'future', size = 'md', class: className } = props;
  const id = useId();
  const locale = formatLocale();
  const today = todayIn();
  const shown = value ? formatDate(value, LONG_DATE, locale) : '';
  const [text, setText] = useState(shown);
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState<MonthRef>(() => value ?? today);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setText(shown);
  }, [shown, editing]);

  const typed = editing ? text.trim() : '';
  const parsed = typed ? parseDate(text, { today, locale, prefer }) : null;
  const ownError = rangeError(parsed, min, max, locale);
  const usable = parsed && !ownError ? parsed : null;

  const revert = () => {
    setEditing(false);
    setText(shown);
  };
  const commit = () => {
    setEditing(false);
    if (!text.trim() && !required) onValue(null);
    else if (usable) {
      onValue(usable);
      setText(formatDate(usable, LONG_DATE, locale));
    } else setText(shown);
  };
  const choose = (date: PlainDate) => {
    onValue(date);
    setEditing(false);
    setOpen(false);
    input.current?.focus();
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLInputElement>) => {
    const { key } = event;
    let handled = true;
    if (key === 'Enter' && editing) commit();
    else if (key === 'Escape' && editing) {
      event.stopPropagation();
      revert();
    } else if (key === 'ArrowDown' && event.altKey) setOpen(true);
    else if ((key === 'ArrowUp' || key === 'ArrowDown') && !editing && value) {
      const next = addDays(value, key === 'ArrowUp' ? 1 : -1);
      if (!outOfRange(next, min, max)) onValue(next);
    } else handled = false;
    if (handled) event.preventDefault();
  };

  const preview = usable ? `→ ${formatDate(usable, LONG_DATE, locale)}` : null;
  const shownError = error ?? ownError ?? (typed && !parsed ? t('core.date.unreadable') : null);
  return (
    <FieldFrame id={id} label={label} hideLabel={hideLabel} hint={preview ?? hint} error={shownError} required={required} class={className}>
      <div ref={box} class={cx('input kit-input w-full', size === 'sm' && 'input-sm', shownError && 'input-error')}>
        <Icon name="calendar" size={16} class="opacity-60" />
        <input
          ref={input}
          id={id}
          type="text"
          inputMode="text"
          autoComplete="off"
          spellcheck={false}
          class="grow"
          value={text}
          placeholder={placeholder ?? t('core.date.placeholder')}
          aria-invalid={shownError ? 'true' : undefined}
          aria-describedby={describedBy(id, preview ?? hint, shownError)}
          onInput={(event) => {
            setEditing(true);
            setText(event.currentTarget.value);
          }}
          onBlur={() => {
            if (editing) commit();
          }}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          class="kit-input-btn"
          aria-label={t('core.date.openCalendar')}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => {
            setMonth(value ?? today);
            setOpen((was) => !was);
          }}
        >
          <Icon name="calendar-days" size={16} />
        </button>
      </div>
      <Popover anchor={box.current} open={open} onClose={() => setOpen(false)} role="dialog" label={label} placement="bottom-start" class="kit-date-popover">
        <MonthGrid month={month} onMonthChange={setMonth} value={value} today={today} min={min} max={max} locale={locale} autoFocus onSelect={choose} />
        <div class="kit-date-shortcuts">
          {SHORTCUTS.map(([offset, name]) => {
            const date = addDays(today, offset);
            return (
              <button key={offset} type="button" class="btn btn-ghost btn-xs" disabled={outOfRange(date, min, max)} onClick={() => choose(date)}>
                {t(name)}
              </button>
            );
          })}
        </div>
      </Popover>
    </FieldFrame>
  );
}

export interface TimeFieldProps {
  label: string;
  hideLabel?: boolean;
  value: PlainTime | null;
  onValue: (time: PlainTime | null) => void;
  /** Minutes between suggestions in the list. */
  step?: number;
  /** Show durations from this time in the list ("10:30 (1 h 30 min)"), as for an end time. */
  durationFrom?: PlainTime | null;
  hint?: string;
  error?: string | null;
  required?: boolean;
  size?: 'sm' | 'md';
  class?: string;
}

/** Scrolls a list (never the page) so `row` shows, centred if asked. */
function revealRow(list: HTMLElement, row: Element, centre: boolean): void {
  const box = list.getBoundingClientRect();
  const at = row.getBoundingClientRect();
  if (centre) list.scrollTop += at.top - box.top - (box.height - at.height) / 2;
  else if (at.top < box.top) list.scrollTop += at.top - box.top;
  else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom;
}

/** A time typed as text ("3pm", "15:30", "noon") or picked from a list. */
export function TimeField(props: Readonly<TimeFieldProps>) {
  const { label, hideLabel, value, onValue, step = 30, durationFrom, hint, error, required, size = 'md', class: className } = props;
  const id = useId();
  const listId = useId();
  const locale = formatLocale();
  const shown = value ? formatTime(value, locale) : '';
  const [text, setText] = useState(shown);
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) setText(shown);
  }, [shown, editing]);

  const options = useMemo(() => {
    const start = durationFrom ? minutesOf(durationFrom) : 0;
    const count = Math.floor((durationFrom ? 1440 - start : 1440) / step);
    return Array.from({ length: count }, (_, index) => timeFromMinutes(start + (durationFrom ? index + 1 : index) * step)).filter(
      (time) => !durationFrom || compareTimes(time, durationFrom) > 0,
    );
  }, [step, durationFrom?.hour, durationFrom?.minute]);

  const parsed = editing && text.trim() ? parseTime(text) : null;
  const unreadable = editing && !!text.trim() && !parsed;

  // Highlight the option nearest the typed or current time.
  const target = parsed ?? value;
  useEffect(() => {
    if (!open) {
      setActive(-1);
      return;
    }
    const minutes = target ? minutesOf(target) : 9 * 60;
    let best = 0;
    options.forEach((option, index) => {
      if (Math.abs(minutesOf(option) - minutes) < Math.abs(minutesOf(options[best] ?? option) - minutes)) best = index;
    });
    setActive(best);
  }, [open, target?.hour, target?.minute]);

  // The chosen time sits mid-list when the list opens; later moves scroll just enough.
  const centred = useRef(false);
  useLayoutEffect(() => {
    if (!open) {
      centred.current = false;
      return;
    }
    const row = active >= 0 ? list.current?.querySelector(`[data-index="${active}"]`) : null;
    if (!list.current || !row) return;
    revealRow(list.current, row, !centred.current);
    centred.current = true;
  }, [open, active]);

  const choose = (time: PlainTime) => {
    onValue(time);
    setEditing(false);
    setText(formatTime(time, locale));
    setOpen(false);
  };

  const commit = () => {
    setEditing(false);
    if (!text.trim()) {
      if (!required) onValue(null);
      else setText(shown);
      return;
    }
    if (parsed) choose(parsed);
    else setText(shown);
  };

  const label12 = (time: PlainTime) => {
    const base = formatTime(time, locale);
    if (!durationFrom) return base;
    return `${base} (${formatDuration(minutesOf(time) - minutesOf(durationFrom), locale)})`;
  };

  const shownError = error ?? (unreadable ? t('core.date.unreadableTime') : null);
  const preview = parsed ? formatTime(parsed, locale) : null;
  return (
    <FieldFrame id={id} label={label} hideLabel={hideLabel} hint={preview && editing ? `→ ${preview}` : hint} error={shownError} required={required} class={className}>
      <div ref={box} class={cx('input kit-input w-full', size === 'sm' && 'input-sm', shownError && 'input-error')}>
        <Icon name="clock" size={16} class="opacity-60" />
        <input
          id={id}
          type="text"
          role="combobox"
          autoComplete="off"
          spellcheck={false}
          class="grow"
          value={text}
          placeholder={t('core.date.timePlaceholder')}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
          aria-invalid={shownError ? 'true' : undefined}
          aria-describedby={describedBy(id, hint, shownError)}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onInput={(event) => {
            setEditing(true);
            setOpen(true);
            setText(event.currentTarget.value);
          }}
          onBlur={() => {
            if (editing) commit();
            setOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
              setActive((index) => Math.min(Math.max(index + (event.key === 'ArrowDown' ? 1 : -1), 0), options.length - 1));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const option = options[active];
              if (editing && parsed) choose(parsed);
              else if (open && option) choose(option);
              else commit();
            } else if (event.key === 'Escape') {
              if (open || editing) {
                event.preventDefault();
                event.stopPropagation();
              }
              setOpen(false);
              setEditing(false);
              setText(shown);
            }
          }}
        />
      </div>
      <Popover anchor={box.current} open={open} onClose={() => setOpen(false)} placement="bottom-start" matchWidth class="kit-time-popover">
        <div ref={list} id={listId} role="listbox" aria-label={label} class="kit-time-list">
          {options.map((option, index) => (
            <div
              key={toISOTime(option)}
              id={`${listId}-${index}`}
              role="option"
              data-index={index}
              aria-selected={!!value && compareTimes(option, value) === 0}
              class={cx('kit-time-option', index === active && 'kit-time-option-active')}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => choose(option)}
            >
              {label12(option)}
            </div>
          ))}
        </div>
      </Popover>
    </FieldFrame>
  );
}
