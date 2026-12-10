// Dates and sizes as Files shows them.
import { formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { formatInstant } from '@lib/time';
import type { FileEntry } from './types';

const DAY_MS = 86_400_000;

/** Short, for a list: the time today, the day this year, the full date before. */
export function listDate(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const then = new Date(ms);
  const today = new Date(now);
  if (then.toDateString() === today.toDateString()) return formatInstant(ms, { hour: 'numeric', minute: '2-digit' });
  if (then.getFullYear() === today.getFullYear() && now - ms < 365 * DAY_MS) return formatInstant(ms, { day: 'numeric', month: 'short' });
  return formatInstant(ms, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** In full, for a tooltip or the details. */
export function fullDate(ms: number): string {
  return ms ? formatInstant(ms, { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

/** The size column: bytes for files, how many items for folders (when counted). */
export function sizeText(entry: FileEntry): string {
  if (!entry.isDir) return formatSize(entry.size);
  return entry.childCount === null ? '' : t('files.items', { count: entry.childCount });
}
