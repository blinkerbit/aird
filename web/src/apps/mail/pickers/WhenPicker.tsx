// Pick a moment: presets (later today, tomorrow, this weekend, next week) or
// a date and time. Used by snooze and follow-up reminders.
import { useState } from 'preact/hooks';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { DateField, TimeField } from '@kit/datetime';
import { t } from '@shell';
import { addDays, dayOfWeek, formatInstant, localTimeZone, toInstant, todayIn, type PlainDate, type PlainTime } from '@lib/time';

export interface Preset {
  readonly id: string;
  readonly label: string;
  readonly at: number;
}

export function snoozePresets(now = Date.now(), zone = localTimeZone()): Preset[] {
  const today = todayIn(zone, now);
  const at = (date: PlainDate, hour: number) => toInstant(date, { hour, minute: 0 }, zone);
  const out: Preset[] = [];
  const later = now + 3 * 3600_000;
  const evening = at(today, 18);
  if (evening - now > 3600_000) out.push({ id: 'later', label: t('mail.when.laterToday'), at: Math.min(later, evening) });
  out.push({ id: 'tomorrow', label: t('mail.when.tomorrow'), at: at(addDays(today, 1), 8) });
  const weekday = dayOfWeek(today);
  if (weekday !== 6 && weekday !== 0) out.push({ id: 'weekend', label: t('mail.when.weekend'), at: at(addDays(today, 6 - weekday), 9) });
  const toMonday = ((8 - weekday) % 7) || 7;
  out.push({ id: 'nextWeek', label: t('mail.when.nextWeek'), at: at(addDays(today, toMonday), 8) });
  out.push({ id: 'nextMonth', label: t('mail.when.nextMonth'), at: at(addDays(today, 30), 8) });
  return out;
}

export function WhenPicker({ title, presets, onDone }: Readonly<{ title: string; presets: readonly Preset[]; onDone: (at: number | null) => void }>) {
  const zone = localTimeZone();
  const [custom, setCustom] = useState(false);
  const [date, setDate] = useState<PlainDate | null>(addDays(todayIn(zone), 1));
  const [time, setTime] = useState<PlainTime | null>({ hour: 8, minute: 0 });
  const at = date && time ? toInstant(date, time, zone) : null;
  const past = at !== null && at <= Date.now();
  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={title}
      size="sm"
      footer={
        custom ? (
          <>
            <Button variant="ghost" onClick={() => setCustom(false)}>
              {t('mail.when.back')}
            </Button>
            <Button variant="primary" disabled={at === null || past} onClick={() => at !== null && onDone(at)}>
              {t('mail.when.pick')}
            </Button>
          </>
        ) : (
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('mail.picker.cancel')}
          </Button>
        )
      }
    >
      {custom ? (
        <div class="grid gap-3">
          <DateField label={t('mail.later.date')} value={date} onValue={setDate} min={todayIn(zone)} prefer="future" />
          <TimeField label={t('mail.later.time')} value={time} onValue={setTime} step={30} error={past ? t('mail.later.past') : null} />
        </div>
      ) : (
        <ul class="mail-picker-list">
          {presets.map((preset) => (
            <li key={preset.id}>
              <button type="button" class="mail-picker-item w-full" onClick={() => onDone(preset.at)}>
                <Icon name="clock" size={16} />
                <span class="flex-1 text-start">{preset.label}</span>
                <span class="text-sm text-fg-muted">{formatInstant(preset.at, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
              </button>
            </li>
          ))}
          <li>
            <button type="button" class="mail-picker-item w-full" onClick={() => setCustom(true)}>
              <Icon name="calendar-clock" size={16} />
              <span class="flex-1 text-start">{t('mail.when.custom')}</span>
            </button>
          </li>
        </ul>
      )}
    </Dialog>
  );
}
