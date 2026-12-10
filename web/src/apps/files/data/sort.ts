// The order a folder shows in: folders first, then by name (numbers in names
// in number order: 'file 2' before 'file 10'), date, size or kind.
import { currentLanguage } from '@lib/i18n';
import { extensionOf } from './kinds';
import type { FileEntry } from './types';

export type SortKey = 'name' | 'modified' | 'size' | 'kind';

export interface SortOrder {
  readonly key: SortKey;
  readonly descending: boolean;
}

const KEYS: readonly SortKey[] = ['name', 'modified', 'size', 'kind'];

/** The setting's text ('name', '-modified') as an order. */
export function parseSort(value: string | undefined): SortOrder {
  const setting = value ?? '';
  const descending = setting.startsWith('-');
  const key = (descending ? setting.slice(1) : setting) as SortKey;
  return KEYS.includes(key) ? { key, descending } : { key: 'name', descending: false };
}

export function sortSetting(order: SortOrder): string {
  return `${order.descending ? '-' : ''}${order.key}`;
}

/** Choosing a key again turns it around; a new key starts the way people expect (newest and biggest first). */
export function nextSort(current: SortOrder, key: SortKey): SortOrder {
  if (current.key === key) return { key, descending: !current.descending };
  return { key, descending: key === 'modified' || key === 'size' };
}

let collator: Intl.Collator | null = null;
let collatorLanguage = '';

function names(): Intl.Collator {
  const language = currentLanguage();
  if (!collator || collatorLanguage !== language) {
    collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
    collatorLanguage = language;
  }
  return collator;
}

function compareBy(key: SortKey, a: FileEntry, b: FileEntry): number {
  switch (key) {
    case 'modified':
      return a.modified - b.modified;
    case 'size':
      return a.isDir && b.isDir ? (a.childCount ?? 0) - (b.childCount ?? 0) : a.size - b.size;
    case 'kind':
      return names().compare(extensionOf(a.name), extensionOf(b.name));
    default:
      return 0;
  }
}

/** A sorted copy: folders before files whatever the order, ties by name. */
export function sortEntries(entries: readonly FileEntry[], order: SortOrder): FileEntry[] {
  const byName = names();
  const sign = order.descending ? -1 : 1;
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const first = compareBy(order.key, a, b) * sign;
    if (first !== 0) return first;
    const name = byName.compare(a.name, b.name);
    return order.key === 'name' ? name * sign : name;
  });
}
