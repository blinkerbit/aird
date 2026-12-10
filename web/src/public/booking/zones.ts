// Time zones for the guest's zone list: every IANA zone the browser knows,
// with its offset now, searchable by name, city or offset ("kolkata", "gmt+5:30").
// (Host screens keep their own copy: a section and a public page can't share code.
// Both should move to a kit time-zone picker.)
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

export interface Zone {
  readonly id: string;
  readonly city: string;
  /** Minutes east of UTC now. */
  readonly offset: number;
  /** "GMT+5:30". */
  readonly gmt: string;
  readonly search: string;
}

export function gmtOffset(minutes: number): string {
  if (!minutes) return 'GMT';
  const sign = minutes > 0 ? '+' : '−';
  const abs = Math.abs(minutes);
  const rest = abs % 60;
  const minutesPart = rest ? ':' + String(rest).padStart(2, '0') : '';
  return `GMT${sign}${Math.floor(abs / 60)}${minutesPart}`;
}

export function cityOf(zone: string): string {
  return (zone.split('/').pop() ?? zone).replaceAll('_', ' ');
}

/** Whether the browser knows the zone. */
export function isZone(zone: string): boolean {
  try {
    formatter('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone the guest's device is in (UTC when it can't say). */
export function guestZone(): string {
  const zone = canonicalZone(localTimeZone());
  return zone && isZone(zone) ? zone : 'UTC';
}

export function zoneOf(id: string, now = Date.now()): Zone {
  let offset = 0;
  try {
    offset = offsetMinutes(now, id);
  } catch {
    offset = 0;
  }
  const gmt = gmtOffset(offset);
  const city = cityOf(id);
  const names = [id, OLD_NAME[id] ?? ''].join(' ').replaceAll('_', ' ');
  return { id, city, offset, gmt, search: `${names} ${gmt} ${gmt.replace('−', '-')}`.toLowerCase() };
}

let all: readonly Zone[] | null = null;

export function allZones(now = Date.now()): readonly Zone[] {
  if (all) return all;
  const ids = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : ['UTC'];
  const names = new Set(['UTC', ...ids.map(canonicalZone)]);
  const list = [...names].map((id) => zoneOf(id, now));
  list.sort((a, b) => a.offset - b.offset || a.id.localeCompare(b.id));
  all = list;
  return list;
}

/** Zones where every typed word matches, cities starting with the first word first. */
export function searchZones(text: string, limit = 60, now = Date.now()): readonly Zone[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const zones = allZones(now);
  if (!words.length) return zones.slice(0, limit);
  const first = words[0] ?? '';
  const found = zones.filter((zone) => words.every((word) => zone.search.includes(word)));
  found.sort((a, b) => Number(!a.city.toLowerCase().startsWith(first)) - Number(!b.city.toLowerCase().startsWith(first)));
  return found.slice(0, limit);
}

export function zoneLabel(id: string, now = Date.now()): string {
  const zone = zoneOf(id, now);
  return `${zone.id.replaceAll('_', ' ')} (${zone.gmt})`;
}
