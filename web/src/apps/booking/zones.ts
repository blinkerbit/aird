// Time zones for the zone field: every IANA zone the browser knows, with its
// current UTC offset, and a search over names, cities and offsets.
// (The guest page has its own small copy: sections can't import each other. Both
// should move to the kit's time-zone picker once the calendar's lands there.)
import { formatter, localTimeZone, offsetMinutes } from '@lib/time';

/**
 * Zones Chrome still names the old way, and their names now. Aird's server
 * only knows the current names (its zone data has no aliases), so every zone
 * the browser gives is renamed before it is shown or sent.
 */
const RENAMED: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};
const OLD_NAME: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(RENAMED).map(([old, now]) => [now, old]));

/** A zone by its current name ("Asia/Calcutta" → "Asia/Kolkata"). */
export function canonicalZone(id: string): string {
  return RENAMED[id] ?? id;
}

/** The zone this device is in, by its current name. */
export function deviceZone(): string {
  return canonicalZone(localTimeZone());
}

export interface ZoneInfo {
  readonly id: string;
  /** "Kolkata", "New York", "UTC". */
  readonly city: string;
  /** Minutes east of UTC right now. */
  readonly offset: number;
  /** "GMT+5:30". */
  readonly gmt: string;
  /** Lower-case text to search: id, city, long name, offset. */
  readonly search: string;
}

const FALLBACK = ['UTC', 'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney', 'America/New_York', 'America/Chicago', 'America/Los_Angeles'];

export function gmtOffset(minutes: number): string {
  if (!minutes) return 'GMT';
  const sign = minutes > 0 ? '+' : '−';
  const abs = Math.abs(minutes);
  const hours = Math.floor(abs / 60);
  const rest = abs % 60;
  const minutesPart = rest ? ':' + String(rest).padStart(2, '0') : '';
  return `GMT${sign}${hours}${minutesPart}`;
}

export function cityOf(zone: string): string {
  const last = zone.split('/').pop() ?? zone;
  return last.replaceAll('_', ' ');
}

function longName(zone: string, now: number): string {
  try {
    const parts = formatter('en', { timeZone: zone, timeZoneName: 'long' }).formatToParts(now);
    return parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

export function zoneIds(): string[] {
  const ids = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : FALLBACK;
  return [...new Set(['UTC', ...ids.map(canonicalZone)])];
}

/** Whether the browser knows this zone. */
export function isZone(zone: string): boolean {
  try {
    formatter('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function zoneInfo(id: string, now = Date.now()): ZoneInfo {
  let offset = 0;
  try {
    offset = offsetMinutes(now, id);
  } catch {
    offset = 0;
  }
  const gmt = gmtOffset(offset);
  const city = cityOf(id);
  const names = `${id} ${OLD_NAME[id] ?? ''}`.replaceAll('_', ' ');
  return { id, city, offset, gmt, search: `${names} ${city} ${longName(id, now)} ${gmt} ${gmt.replace('−', '-')}`.toLowerCase() };
}

let cache: { at: number; zones: ZoneInfo[] } | null = null;

/** Every zone, by offset then name. Built once an hour (offsets move with daylight saving). */
export function allZones(now = Date.now()): readonly ZoneInfo[] {
  if (cache && now - cache.at < 3_600_000) return cache.zones;
  const zones = zoneIds()
    .map((id) => zoneInfo(id, now))
    .sort((a, b) => a.offset - b.offset || a.id.localeCompare(b.id));
  cache = { at: now, zones };
  return zones;
}

/** Zones matching what was typed (every word must match), best first: the device's zone, then city prefix. */
export function searchZones(text: string, limit = 50, now = Date.now()): readonly ZoneInfo[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const zones = allZones(now);
  if (!words.length) return zones.slice(0, limit);
  const here = deviceZone();
  const found = zones.filter((zone) => words.every((word) => zone.search.includes(word)));
  const first = words[0] ?? '';
  const rank = (zone: ZoneInfo) => {
    if (zone.id === here) return 0;
    return zone.city.toLowerCase().startsWith(first) ? 1 : 2;
  };
  found.sort((a, b) => rank(a) - rank(b));
  return found.slice(0, limit);
}

export function zoneLabel(id: string, now = Date.now()): string {
  const info = zoneInfo(id, now);
  return `${info.city} (${info.gmt})`;
}
