// Reminders: minutes, hours, days or weeks before, as a notification or an
// email; or the calendar's defaults. Stalwart fires them; Aird shows them.
import { Button, IconButton } from '@kit/button';
import { Check, Select, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { Chip } from '@kit/chip';
import { formatDuration, formatLocale } from '@lib/time';
import { t } from '@shell';
import type { AlertDraft } from '../draft';
import { localId } from '../draft';

type Unit = 'minutes' | 'hours' | 'days' | 'weeks';

const UNIT_MINUTES: Readonly<Record<Unit, number>> = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };
const QUICK: readonly number[] = [0, 5, 10, 30, 60, 1440];

function split(minutes: number): { amount: number; unit: Unit } {
  const abs = Math.abs(minutes);
  if (abs && abs % 10080 === 0) return { amount: abs / 10080, unit: 'weeks' };
  if (abs && abs % 1440 === 0) return { amount: abs / 1440, unit: 'days' };
  if (abs && abs % 60 === 0) return { amount: abs / 60, unit: 'hours' };
  return { amount: abs, unit: 'minutes' };
}

/** How long, in words: "10 min", "1 day", "2 weeks". */
function amountOf(minutes: number): string {
  const { amount, unit } = split(minutes);
  if (unit === 'minutes' || unit === 'hours') return formatDuration(Math.abs(minutes), formatLocale());
  if (unit === 'days') return amount === 1 ? t('calendar.reminder.oneDay') : t('calendar.reminder.days', { n: amount });
  return amount === 1 ? t('calendar.reminder.oneWeek') : t('calendar.reminder.weeks', { n: amount });
}

/** "10 min before", "1 day before", "At the start". */
export function reminderText(minutes: number, allDay = false): string {
  if (minutes === 0) return allDay ? t('calendar.reminder.onTheDay') : t('calendar.reminder.atStart');
  const amountText = amountOf(minutes);
  return minutes > 0 ? t('calendar.reminder.before', { time: amountText }) : t('calendar.reminder.after', { time: amountText });
}

export interface ReminderPickerProps {
  readonly alerts: readonly AlertDraft[];
  readonly useDefaults: boolean;
  /** The calendar's default reminders, shown when they apply. */
  readonly defaults: readonly AlertDraft[];
  readonly allDay: boolean;
  readonly onChange: (alerts: AlertDraft[], useDefaults: boolean) => void;
  /** Hide the "use the calendar's defaults" switch (when editing the defaults themselves). */
  readonly noDefaults?: boolean;
}

export function ReminderPicker({ alerts, useDefaults, defaults, allDay, onChange, noDefaults }: Readonly<ReminderPickerProps>) {
  const units: ChoiceOption<Unit>[] = [
    { value: 'minutes', label: t('calendar.reminder.unit.minutes') },
    { value: 'hours', label: t('calendar.reminder.unit.hours') },
    { value: 'days', label: t('calendar.reminder.unit.days') },
    { value: 'weeks', label: t('calendar.reminder.unit.weeks') },
  ];
  const actions: ChoiceOption<AlertDraft['action']>[] = [
    { value: 'display', label: t('calendar.reminder.notification') },
    { value: 'email', label: t('calendar.reminder.email') },
  ];
  const replace = (index: number, next: AlertDraft | null) => {
    const list = [...alerts];
    if (next) list[index] = next;
    else list.splice(index, 1);
    onChange(list, false);
  };
  const add = (minutes: number) => {
    if (alerts.some((alert) => alert.minutes === minutes && alert.action === 'display')) return;
    onChange([...alerts, { id: localId('a'), minutes, action: 'display' }], false);
  };
  return (
    <div class="flex flex-col gap-2">
      {noDefaults ? null : (
        <Check
          variant="switch"
          size="sm"
          label={t('calendar.reminder.useDefaults')}
          description={defaults.length ? defaults.map((alert) => reminderText(alert.minutes, allDay)).join(', ') : t('calendar.reminder.noDefaults')}
          checked={useDefaults}
          onChange={(on) => onChange(on ? [] : defaults.map((alert) => ({ ...alert, id: localId('a') })), on)}
        />
      )}
      {useDefaults && !noDefaults ? null : (
        <>
          <ul class="flex flex-col gap-2" aria-label={t('calendar.editor.reminders')}>
            {alerts.map((alert, index) => {
              const { amount, unit } = split(alert.minutes);
              return (
                <li key={alert.id} class="flex flex-wrap items-end gap-2">
                  <TextField
                    label={t('calendar.reminder.amount')}
                    hideLabel
                    type="number"
                    min={0}
                    max={999}
                    size="sm"
                    class="w-20"
                    value={String(amount)}
                    onValue={(text) => {
                      const n = Math.max(0, Math.min(999, Math.floor(Number(text) || 0)));
                      replace(index, { ...alert, minutes: n * UNIT_MINUTES[unit] });
                    }}
                  />
                  <Select<Unit>
                    label={t('calendar.reminder.unit.label')}
                    hideLabel
                    size="sm"
                    options={units}
                    value={unit}
                    onChange={(value) => replace(index, { ...alert, minutes: amount * UNIT_MINUTES[value] })}
                  />
                  <span class="text-fg-muted self-center text-sm">{t('calendar.reminder.beforeWord')}</span>
                  <Select<AlertDraft['action']>
                    label={t('calendar.reminder.how')}
                    hideLabel
                    size="sm"
                    options={actions}
                    value={alert.action}
                    onChange={(value) => replace(index, { ...alert, action: value })}
                  />
                  <IconButton icon="x" label={t('calendar.reminder.remove')} size="sm" variant="ghost" onClick={() => replace(index, null)} />
                </li>
              );
            })}
          </ul>
          <div class="flex flex-wrap items-center gap-1">
            {QUICK.filter((minutes) => !alerts.some((alert) => alert.minutes === minutes)).map((minutes) => (
              <Chip key={minutes} size="sm" icon="plus" label={reminderText(minutes, allDay)} onClick={() => add(minutes)} />
            ))}
            <Button size="sm" variant="ghost" icon="bell" onClick={() => add(15)}>
              {t('calendar.reminder.add')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
