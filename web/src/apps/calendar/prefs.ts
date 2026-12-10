// The calendar's settings: declared in the manifest, read with useSetting.
import type { TagColor } from '@contracts/wire.generated';
import { getSetting, setSetting, useSetting } from '@shell';
import { formatLocale, localTimeZone, weekStartFor } from '@lib/time';
import { validZone } from './model/time';
import type { View } from './range';

export { SETTINGS } from './settings';


/** The zone the calendar shows times in: pinned, or this device's. */
export function useDisplayZone(): string {
  const [zone] = useSetting<string>('calendar.zone');
  return validZone(zone) ?? localTimeZone();
}

export function useSecondZone(): string | null {
  const [zone] = useSetting<string>('calendar.secondZone');
  return validZone(zone);
}

export function useWeekStart(): number {
  const [start] = useSetting<number | null>('calendar.weekStart');
  return typeof start === 'number' && start >= 0 && start <= 6 ? start : weekStartFor(formatLocale());
}

export function useWorkDays(): readonly number[] {
  const [days] = useSetting<unknown>('calendar.workDays');
  const list = Array.isArray(days) ? days.filter((day): day is number => typeof day === 'number' && day >= 0 && day <= 6) : [];
  return list.length ? list : [1, 2, 3, 4, 5];
}

export function useHidden(): ReadonlySet<string> {
  const [hidden] = useSetting<readonly string[] | null>('calendar.hidden');
  return new Set(Array.isArray(hidden) ? hidden : []);
}

/** Show or hide one calendar (`account/calendarId`, or `extra:<name>`). */
export function toggleHidden(key: string, hide: boolean): void {
  const now = new Set(getSetting<readonly string[] | null>('calendar.hidden') ?? []);
  if (hide) now.add(key);
  else now.delete(key);
  void setSetting('calendar.hidden', [...now]);
}

/** My own colours for calendars (`account/calendarId` to a tag colour). */
export function useMyColors(): Readonly<Record<string, TagColor>> {
  const [colors] = useSetting<Readonly<Record<string, TagColor>> | null>('calendar.colors');
  return colors && typeof colors === 'object' ? colors : {};
}

export function setMyColor(key: string, color: TagColor | null): void {
  const now = { ...getSetting<Readonly<Record<string, TagColor>> | null>('calendar.colors') };
  if (color) now[key] = color;
  else delete now[key];
  void setSetting('calendar.colors', now);
}

export function defaultView(phone: boolean): View {
  const saved = getSetting<View | null>('calendar.view');
  if (saved) return saved;
  return phone ? '3day' : 'week';
}

export function defaultDuration(): number {
  const minutes = getSetting<number | null>('calendar.defaultDuration');
  return typeof minutes === 'number' && minutes > 0 ? minutes : 60;
}
