// Calendar preferences: the zones times show in, the week, the working day
// (saved in Stalwart, so free/busy marks other times as unavailable), and the
// extra calendars.
import { useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { TimeField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { toast } from '@kit/toast';
import { formatDate, formatLocale, localTimeZone, timeFromMinutes, toISOTime, minutesOf, weekStartFor } from '@lib/time';
import type { PlainTime } from '@lib/time';
import { getSetting, setSetting, t } from '@shell';
import { failureText, loadCalendarSettings, settingsMissing } from './data';
import { ZonePicker } from './pickers/ZonePicker';

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

export interface WorkingHours {
  readonly enable: boolean;
  readonly timeZone: string | null;
  readonly days: readonly number[];
  readonly start: PlainTime;
  readonly end: PlainTime;
}

/** Stalwart's x:CalendarSettings working hours, read into one interval. */
export function readWorkingHours(settings: unknown): WorkingHours {
  const value = settings as { workingHours?: { enable?: boolean; timeZone?: string | null; slots?: Record<string, { days?: Record<string, boolean>; start?: string; end?: string }> } } | null;
  const hours = value?.workingHours;
  const slot = Object.values(hours?.slots ?? {})[0];
  const time = (text: string | undefined, fallback: PlainTime): PlainTime => {
    const match = /^(\d{1,2}):(\d{2})/.exec(text ?? '');
    return match ? { hour: Number(match[1]), minute: Number(match[2]) } : fallback;
  };
  const days = DAY_NAMES.flatMap((name, index) => (slot?.days?.[name] ? [index] : []));
  return {
    enable: Boolean(hours?.enable),
    timeZone: hours?.timeZone ?? null,
    days: days.length ? days : [1, 2, 3, 4, 5],
    start: time(slot?.start, { hour: 9, minute: 0 }),
    end: time(slot?.end, { hour: 17, minute: 0 }),
  };
}

function writeWorkingHours(hours: WorkingHours): Record<string, unknown> {
  return {
    enable: hours.enable,
    timeZone: hours.timeZone,
    slots: { '0': { days: Object.fromEntries(hours.days.map((day): [string, boolean] => [DAY_NAMES[day] ?? 'monday', true])), start: toISOTime(hours.start), end: toISOTime(hours.end) } },
  };
}

export interface SettingsDialogProps {
  readonly account: string | null;
  /** Stalwart's calendar settings record: undefined while it loads, null when there's none. */
  readonly settings: unknown;
  readonly regions: readonly { code: string; name: string }[];
  readonly onClose: () => void;
}

export function SettingsDialog({ account, settings, regions, onClose }: Readonly<SettingsDialogProps>) {
  const locale = formatLocale();
  const [zone, setZone] = useState<string>(getSetting<string>('calendar.zone') ?? '');
  const [second, setSecond] = useState<string>(getSetting<string>('calendar.secondZone') ?? '');
  const [weekStart, setWeekStart] = useState<string>(String(getSetting<number | null>('calendar.weekStart') ?? ''));
  const [workDays, setWorkDays] = useState<readonly number[]>(getSetting<readonly number[]>('calendar.workDays') ?? [1, 2, 3, 4, 5]);
  const [weekNumbers, setWeekNumbers] = useState(Boolean(getSetting('calendar.weekNumbers')));
  const [declined, setDeclined] = useState(Boolean(getSetting('calendar.showDeclined')));
  const [length, setLength] = useState(String(getSetting<number>('calendar.defaultDuration') ?? 60));
  const [birthdays, setBirthdays] = useState(Boolean(getSetting('calendar.birthdays')));
  const [holidays, setHolidays] = useState<string>(getSetting<string>('calendar.holidays') ?? '');
  // Working hours follow Stalwart's record (which may arrive after the dialog
  // opens) until they're edited, and only edited hours are written back: saving
  // other settings never overwrites them with what the dialog started with.
  const loaded = readWorkingHours(settings);
  const [edited, setHours] = useState<WorkingHours | null>(null);
  const hours = edited ?? loaded;
  // They can be changed once the account and Stalwart's record (or its absence) are known,
  // and only where Stalwart's settings can be reached.
  const hoursMissing = account !== null && settingsMissing.value.has(account);
  const hoursReady = account !== null && settings !== undefined && !hoursMissing;
  let hoursNote = t('calendar.settings.workingHoursHint');
  if (hoursMissing) hoursNote = t('calendar.settings.workingHoursMissing');
  else if (!hoursReady) hoursNote = t('calendar.settings.workingHoursLoading');

  const dayLabel = (day: number, width: 'short' | 'long') => formatDate({ year: 2001, month: 1, day: 7 + day }, { weekday: width, timeZone: 'UTC' }, locale);
  const localeStart = weekStartFor(locale);
  const weekOptions: ChoiceOption<string>[] = [
    { value: '', label: t('calendar.settings.weekStartLocale', { day: dayLabel(localeStart, 'long') }) },
    ...[6, 0, 1].map((day) => ({ value: String(day), label: dayLabel(day, 'long') })),
  ];
  const lengthOptions: ChoiceOption<string>[] = [15, 30, 45, 60, 90, 120].map((minutes) => ({ value: String(minutes), label: t('calendar.settings.minutes', { n: minutes }) }));
  const holidayOptions: ChoiceOption<string>[] = [
    { value: '', label: t('calendar.settings.holidaysNone') },
    { value: 'IN', label: t('calendar.settings.holidaysIndia') },
    ...regions.map((region) => ({ value: region.code, label: t('calendar.settings.holidaysRegion', { region: region.name }) })),
  ];

  async function save() {
    await Promise.all([
      setSetting('calendar.zone', zone),
      setSetting('calendar.secondZone', second),
      setSetting('calendar.weekStart', weekStart === '' ? null : Number(weekStart)),
      setSetting('calendar.workDays', [...workDays].sort((a, b) => a - b)),
      setSetting('calendar.weekNumbers', weekNumbers),
      setSetting('calendar.showDeclined', declined),
      setSetting('calendar.defaultDuration', Number(length)),
      setSetting('calendar.birthdays', birthdays),
      setSetting('calendar.holidays', holidays),
    ]);
    if (account && edited && JSON.stringify(edited) !== JSON.stringify(loaded)) {
      try {
        const [reply] = await getEngine().jmap([['x:CalendarSettings/set', { accountId: account, update: { singleton: { workingHours: writeWorkingHours(edited) } } }]]);
        const failed = (reply?.notUpdated as Record<string, { description?: string }> | undefined)?.singleton;
        if (failed) throw new Error(failed.description ?? 'not saved');
        void loadCalendarSettings(account);
      } catch (error) {
        toast({ message: failureText(error), tone: 'error' });
        throw error;
      }
    }
    toast(t('calendar.settings.saved'));
    onClose();
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('calendar.settings.title')}
      size="md"
      variant="sheet"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('calendar.cancel')}
          </Button>
          <Button variant="primary" icon="check" onClick={save} onError={() => undefined}>
            {t('calendar.editor.save')}
          </Button>
        </>
      }
    >
      <div class="flex flex-col gap-5">
        <section class="flex flex-col gap-2" aria-labelledby="cal-set-zones">
          <h3 id="cal-set-zones" class="font-semibold">
            {t('calendar.settings.zones')}
          </h3>
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm">{t('calendar.settings.displayZone')}</span>
            <ZonePicker label={t('calendar.settings.displayZone')} value={zone || null} automaticLabel={t('calendar.settings.automatic')} onChange={(next) => setZone(next ?? '')} />
          </div>
          <Check label={t('calendar.settings.secondZone')} description={t('calendar.settings.secondZoneHint')} checked={second !== ''} onChange={(on) => setSecond(on ? second || 'UTC' : '')} />
          {second ? <ZonePicker label={t('calendar.settings.secondZone')} value={second} onChange={(next) => setSecond(next ?? 'UTC')} /> : null}
        </section>
        <section class="flex flex-col gap-2" aria-labelledby="cal-set-week">
          <h3 id="cal-set-week" class="font-semibold">
            {t('calendar.settings.week')}
          </h3>
          <Select<string> label={t('calendar.settings.weekStart')} options={weekOptions} value={weekStart} onChange={setWeekStart} />
          <fieldset class="flex flex-col gap-1">
            <legend class="kit-field-label">{t('calendar.settings.workDays')}</legend>
            <div class="flex flex-wrap gap-1">
              {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                <Chip
                  key={day}
                  size="sm"
                  label={dayLabel(day, 'short')}
                  title={dayLabel(day, 'long')}
                  selected={workDays.includes(day)}
                  onClick={() => setWorkDays(workDays.includes(day) ? workDays.filter((d) => d !== day) : [...workDays, day])}
                />
              ))}
            </div>
          </fieldset>
          <Select<string> label={t('calendar.settings.defaultLength')} options={lengthOptions} value={length} onChange={setLength} />
          <Check label={t('calendar.settings.weekNumbers')} checked={weekNumbers} onChange={setWeekNumbers} />
          <Check label={t('calendar.settings.showDeclined')} checked={declined} onChange={setDeclined} />
        </section>
        <section class="flex flex-col gap-2" aria-labelledby="cal-set-hours">
          <h3 id="cal-set-hours" class="font-semibold">
            {t('calendar.settings.workingHours')}
          </h3>
          <Check
            variant="switch"
            label={t('calendar.settings.workingHoursOn')}
            description={hoursNote}
            checked={hours.enable}
            disabled={!hoursReady}
            onChange={(enable) => setHours({ ...hours, enable, timeZone: hours.timeZone ?? (zone || localTimeZone()) })}
          />
          {hours.enable ? (
            <>
              <div class="flex flex-wrap items-end gap-2">
                <TimeField label={t('calendar.settings.from')} value={hours.start} step={30} onValue={(start) => start && setHours({ ...hours, start })} size="sm" />
                <TimeField
                  label={t('calendar.settings.to')}
                  value={hours.end}
                  step={30}
                  durationFrom={hours.start}
                  onValue={(end) => end && setHours({ ...hours, end: minutesOf(end) <= minutesOf(hours.start) ? timeFromMinutes(minutesOf(hours.start) + 60) : end })}
                  size="sm"
                />
                <ZonePicker label={t('calendar.settings.workingZone')} value={hours.timeZone} onChange={(timeZone) => setHours({ ...hours, timeZone })} />
              </div>
              <div class="flex flex-wrap gap-1" role="group" aria-label={t('calendar.settings.workingDays')}>
                {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                  <Chip
                    key={day}
                    size="sm"
                    label={dayLabel(day, 'short')}
                    title={dayLabel(day, 'long')}
                    selected={hours.days.includes(day)}
                    onClick={() => setHours({ ...hours, days: hours.days.includes(day) ? hours.days.filter((d) => d !== day) : [...hours.days, day] })}
                  />
                ))}
              </div>
            </>
          ) : null}
        </section>
        <section class="flex flex-col gap-2" aria-labelledby="cal-set-extras">
          <h3 id="cal-set-extras" class="font-semibold">
            {t('calendar.aside.other')}
          </h3>
          <Check label={t('calendar.extras.birthdays')} description={t('calendar.settings.birthdaysHint')} checked={birthdays} onChange={setBirthdays} />
          <Select<string> label={t('calendar.settings.holidays')} options={holidayOptions} value={holidays} onChange={setHolidays} />
        </section>
      </div>
    </Dialog>
  );
}
