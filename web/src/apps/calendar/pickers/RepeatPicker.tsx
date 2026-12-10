// Repeat: presets ("Every weekday", "Monthly on the second Tuesday"), a custom
// rule (every N days/weeks/months/years, on which days, until when), and the
// rule in plain words.
import { useId, useState } from 'preact/hooks';
import { Chip } from '@kit/chip';
import { DateField } from '@kit/datetime';
import { RadioGroup, Select, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { addDays, dayOfWeek, formatDate, formatLocale } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { describeRule, nthInMonth, presetOf, presetRule } from '../model/repeat';
import type { RepeatPreset } from '../model/repeat';
import { formatLocal, parseLocal } from '../model/time';
import type { Frequency, RecurrenceRule, Weekday } from '../model/types';
import { weekdayName, weekdayNumber } from '../model/types';

export interface RepeatPickerProps {
  readonly rules: readonly RecurrenceRule[];
  readonly start: PlainDate;
  /** 'YYYY-MM-DDTHH:MM:SS' of the first occurrence, for the summary. */
  readonly startLocal: string;
  readonly weekStart: number;
  readonly onChange: (rules: RecurrenceRule[]) => void;
}

type Unit = 'daily' | 'weekly' | 'monthly' | 'yearly';
type MonthMode = 'day' | 'nth' | 'last';
type Ends = 'never' | 'until' | 'count';

function weekdayText(day: Weekday, width: 'long' | 'short' | 'narrow', locale: string): string {
  return formatDate({ year: 2001, month: 1, day: 7 + weekdayNumber(day) }, { weekday: width, timeZone: 'UTC' }, locale);
}

export function RepeatPicker({ rules, start, startLocal, weekStart, onChange }: Readonly<RepeatPickerProps>) {
  const locale = formatLocale();
  const id = useId();
  const preset = presetOf(rules, start);
  const day = weekdayName(dayOfWeek(start));
  const { nth, last } = nthInMonth(start);
  const nthLabel = t(`calendar.repeat.nth${Math.min(4, nth)}` as `calendar.repeat.nth${1 | 2 | 3 | 4}`);
  const options: ChoiceOption<RepeatPreset>[] = [
    { value: 'none', label: t('calendar.repeat.none') },
    { value: 'daily', label: t('calendar.repeat.everyDay') },
    { value: 'weekdays', label: t('calendar.repeat.everyWeekday') },
    { value: 'weekly', label: t('calendar.repeat.weeklyOn', { day: weekdayText(day, 'long', locale) }) },
    { value: 'monthlyDay', label: t('calendar.repeat.monthlyOnDay', { n: start.day }) },
    { value: 'monthlyNth', label: t('calendar.repeat.monthlyOnThe', { nth: nthLabel, day: weekdayText(day, 'long', locale) }) },
    ...(last ? [{ value: 'monthlyLast' as const, label: t('calendar.repeat.monthlyOnThe', { nth: t('calendar.repeat.nthLast'), day: weekdayText(day, 'long', locale) }) }] : []),
    { value: 'yearly', label: t('calendar.repeat.yearlyOn', { date: formatDate(start, { day: 'numeric', month: 'long', timeZone: 'UTC' }, locale) }) },
    { value: 'custom', label: t('calendar.repeat.customEllipsis') },
  ];
  const rule = rules[0] ?? null;
  // "Custom…" opens the custom rule even while the rule still matches a preset.
  const [customAsked, setCustomAsked] = useState(false);
  const custom = rule !== null && (customAsked || shownPreset(preset, rule) === 'custom');
  return (
    <div class="flex flex-col gap-3">
      <Select<RepeatPreset>
        label={t('calendar.editor.repeat')}
        options={options}
        value={custom ? 'custom' : preset}
        onChange={(value) => {
          setCustomAsked(value === 'custom');
          if (value === 'none') onChange([]);
          else if (value === 'custom') onChange([rule ?? (presetRule('weekly', start) as RecurrenceRule)]);
          else onChange([presetRule(value, start) as RecurrenceRule]);
        }}
      />
      {rule && custom ? <CustomRule id={id} rule={rule} start={start} weekStart={weekStart} onChange={(next) => onChange([next, ...rules.slice(1)])} /> : null}
      {rule ? (
        <p class="text-fg-muted flex items-center gap-1 text-sm" aria-live="polite">
          {describeRule(rule, startLocal, locale)}
          {rules.length > 1 ? ` ${t('calendar.repeat.moreRules', { n: rules.length - 1 })}` : ''}
        </p>
      ) : null}
    </div>
  );
}

/** A preset with an end or an interval shows as custom. */
function shownPreset(preset: RepeatPreset, rule: RecurrenceRule | null | undefined): RepeatPreset {
  if (preset === 'none' || preset === 'custom' || !rule) return preset;
  return rule.count || rule.until || (rule.interval ?? 1) > 1 ? 'custom' : preset;
}

function monthModeOf(rule: RecurrenceRule): MonthMode {
  if (rule.byDay?.some((nd) => nd.nthOfPeriod === -1)) return 'last';
  return rule.byDay?.some((nd) => nd.nthOfPeriod) ? 'nth' : 'day';
}

function endsOf(rule: RecurrenceRule): Ends {
  if (rule.count) return 'count';
  return rule.until ? 'until' : 'never';
}

function CustomRule({ id, rule, start, weekStart, onChange }: Readonly<{ id: string; rule: RecurrenceRule; start: PlainDate; weekStart: number; onChange: (rule: RecurrenceRule) => void }>) {
  const locale = formatLocale();
  const unit: Unit = rule.frequency === 'daily' || rule.frequency === 'weekly' || rule.frequency === 'monthly' || rule.frequency === 'yearly' ? rule.frequency : 'daily';
  const interval = rule.interval ?? 1;
  const day = weekdayName(dayOfWeek(start));
  const days = (rule.byDay ?? []).filter((nd) => !nd.nthOfPeriod).map((nd) => nd.day);
  const monthMode = monthModeOf(rule);
  const ends = endsOf(rule);
  const untilDate = parseLocal(rule.until)?.date ?? null;
  const { nth, last } = nthInMonth(start);
  const ordered = Array.from({ length: 7 }, (_, index) => weekdayName((weekStart + index) % 7));

  const set = (patch: Partial<Record<keyof RecurrenceRule, unknown>>) => {
    const next: Record<string, unknown> = { ...rule, ...patch };
    for (const [key, value] of Object.entries(next)) if (value === undefined) delete next[key];
    onChange(next as unknown as RecurrenceRule);
  };
  const units: ChoiceOption<Unit>[] = [
    { value: 'daily', label: t('calendar.repeat.unit.days') },
    { value: 'weekly', label: t('calendar.repeat.unit.weeks') },
    { value: 'monthly', label: t('calendar.repeat.unit.months') },
    { value: 'yearly', label: t('calendar.repeat.unit.years') },
  ];
  return (
    <fieldset class="cal-subpanel flex flex-col gap-3" aria-labelledby={`${id}-legend`}>
      <legend id={`${id}-legend`} class="sr-only">
        {t('calendar.repeat.custom')}
      </legend>
      <div class="flex flex-wrap items-end gap-2">
        <TextField
          label={t('calendar.repeat.every')}
          type="number"
          min={1}
          max={999}
          value={String(interval)}
          onValue={(text) => {
            const n = Math.max(1, Math.min(999, Math.floor(Number(text) || 1)));
            set({ interval: n === 1 ? undefined : n });
          }}
          class="w-24"
          size="sm"
        />
        <Select<Unit>
          label={t('calendar.repeat.unit.label')}
          hideLabel
          size="sm"
          options={units}
          value={unit}
          onChange={(value: Frequency & Unit) => {
            if (value === 'weekly') set({ frequency: value, byDay: [{ '@type': 'NDay', day }], byMonthDay: undefined });
            else if (value === 'monthly') set({ frequency: value, byDay: undefined, byMonthDay: [start.day] });
            else set({ frequency: value, byDay: undefined, byMonthDay: undefined });
          }}
        />
      </div>
      {unit === 'weekly' ? (
        <div role="group" aria-label={t('calendar.repeat.onDays')} class="flex flex-wrap gap-1">
          {ordered.map((weekday) => {
            const on = days.includes(weekday) || (days.length === 0 && weekday === day);
            return (
              <Chip
                key={weekday}
                label={weekdayText(weekday, 'short', locale)}
                title={weekdayText(weekday, 'long', locale)}
                selected={on}
                size="sm"
                onClick={() => {
                  const now = new Set(days.length ? days : [day]);
                  if (on) now.delete(weekday);
                  else now.add(weekday);
                  if (!now.size) now.add(day);
                  set({ byDay: ordered.filter((d) => now.has(d)).map((d) => ({ '@type': 'NDay', day: d })) });
                }}
              />
            );
          })}
        </div>
      ) : null}
      {unit === 'monthly' ? (
        <RadioGroup<MonthMode>
          label={t('calendar.repeat.monthlyHow')}
          value={monthMode}
          options={[
            { value: 'day', label: t('calendar.repeat.monthlyOnDay', { n: start.day }) },
            { value: 'nth', label: t('calendar.repeat.monthlyOnThe', { nth: t(`calendar.repeat.nth${Math.min(4, nth)}` as `calendar.repeat.nth${1 | 2 | 3 | 4}`), day: weekdayText(day, 'long', locale) }) },
            ...(last ? [{ value: 'last' as const, label: t('calendar.repeat.monthlyOnThe', { nth: t('calendar.repeat.nthLast'), day: weekdayText(day, 'long', locale) }) }] : []),
          ]}
          onChange={(value) => {
            if (value === 'day') set({ byDay: undefined, byMonthDay: [start.day] });
            else set({ byMonthDay: undefined, byDay: [{ '@type': 'NDay', day, nthOfPeriod: value === 'last' ? -1 : Math.min(4, nth) }] });
          }}
        />
      ) : null}
      <RadioGroup<Ends>
        label={t('calendar.repeat.ends')}
        value={ends}
        options={[
          { value: 'never', label: t('calendar.repeat.endsNever') },
          { value: 'until', label: t('calendar.repeat.endsOn') },
          { value: 'count', label: t('calendar.repeat.endsAfter') },
        ]}
        onChange={(value) => {
          if (value === 'never') set({ count: undefined, until: undefined });
          else if (value === 'until') set({ count: undefined, until: formatLocal(addDays(start, 30), { hour: 23, minute: 59 }, 59) });
          else set({ until: undefined, count: 10 });
        }}
      />
      {ends === 'until' ? (
        <DateField
          label={t('calendar.repeat.endDate')}
          value={untilDate}
          min={start}
          onValue={(date) => {
            if (date) set({ until: formatLocal(date, { hour: 23, minute: 59 }, 59) });
          }}
          size="sm"
        />
      ) : null}
      {ends === 'count' ? (
        <TextField
          label={t('calendar.repeat.occurrences')}
          type="number"
          min={1}
          max={999}
          value={String(rule.count ?? 10)}
          onValue={(text) => set({ count: Math.max(1, Math.min(999, Math.floor(Number(text) || 1))) })}
          class="w-32"
          size="sm"
        />
      ) : null}
    </fieldset>
  );
}
