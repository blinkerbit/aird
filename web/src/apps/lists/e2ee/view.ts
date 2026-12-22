// Records as the page shows them: an end-to-end list's sealed fields opened
// (see sealed.ts). A record without sealed values is passed on unchanged, so
// plain lists cost nothing. Opened lists and lines go into the device's
// encrypted search (kinds 'list' and 'line'), so the app-wide search finds them.
import type { DataRecord } from '@engine';
import { loadE2EE } from '@kit/e2ee/lib';
import { t } from '@shell';
import { isLocked, itemField, listSpace, looksSealed, NOTES_FIELD, shown, shownLabels, TITLE_FIELD } from './sealed';
import { lineUrl } from './write';

/** Whether a record (list or line) has anything sealed. */
function anySealed(raw: Readonly<Record<string, unknown>>): boolean {
  if (looksSealed(raw['title']) || looksSealed(raw['notes']) || looksSealed(raw['text'])) return true;
  const labels = raw['labels'];
  return Array.isArray(labels) && labels.length === 1 && looksSealed(labels[0]);
}

const indexed = new Set<string>();

function index(doc: { id: string; space: string; kind: string; title: string; text: string; at: number; url: string }): void {
  const key = `${doc.id}|${doc.title}|${doc.text}`;
  if (indexed.has(key) || !doc.text.trim()) return;
  indexed.add(key);
  void loadE2EE()
    .then((lib) => lib.search.put(doc))
    .catch(() => indexed.delete(key));
}

const atOf = (raw: Readonly<Record<string, unknown>>) => {
  const at = Date.parse(typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '');
  return Number.isFinite(at) ? at : Date.now();
};

/** A list record with its title and description opened ('' while opening; "Locked list" when this device can't). */
export function openList<T extends DataRecord>(raw: T): T {
  if (!anySealed(raw)) return raw;
  const space = listSpace(raw.id);
  const sealedTitle = typeof raw['title'] === 'string' ? raw['title'] : '';
  const title = isLocked(sealedTitle) ? t('lists.e2ee.lockedTitle') : shown(space, TITLE_FIELD, sealedTitle);
  const notes = typeof raw['notes'] === 'string' && !isLocked(raw['notes']) ? shown(space, NOTES_FIELD, raw['notes']) : '';
  if (title && !isLocked(sealedTitle)) index({ id: `list:${raw.id}`, space, kind: 'list', title, text: `${title}\n${notes}`, at: atOf(raw), url: `/lists?id=${encodeURIComponent(raw.id)}` });
  return { ...raw, title, notes, sealed: true, locked: isLocked(sealedTitle) };
}

/** A line's record with its text, notes and labels opened. */
export function openLine<T extends Readonly<Record<string, unknown>>>(raw: T, listId: string, listTitle = ''): T {
  if (!anySealed(raw)) return raw;
  const id = (typeof raw['id'] === 'string' ? raw['id'] : '').replace(/^#/, '');
  const space = listSpace(listId);
  const sealedText = typeof raw['text'] === 'string' ? raw['text'] : '';
  const text = isLocked(sealedText) ? '🔒' : shown(space, itemField(id, 'text'), sealedText);
  const notes = typeof raw['notes'] === 'string' ? shown(space, itemField(id, 'notes'), raw['notes']) : '';
  const labels = Array.isArray(raw['labels']) ? shownLabels(space, itemField(id, 'labels'), raw['labels'] as string[]) : [];
  if (text && looksSealed(sealedText) && !isLocked(sealedText)) {
    index({ id: `line:${id}`, space, kind: 'line', title: listTitle, text: `${text}\n${notes === '🔒' ? '' : notes}`, at: atOf(raw), url: lineUrl(listId, id) });
  }
  return { ...raw, text, notes: notes === '🔒' ? '' : notes, labels };
}

/** A line or list is gone: take it out of the device's search. */
export function unindex(ids: readonly string[], kind: 'line' | 'list'): void {
  if (!ids.length) return;
  void loadE2EE()
    .then(async (lib) => {
      for (const id of ids) await lib.search.remove(`${kind}:${id}`);
      if (kind === 'list') for (const id of ids) await lib.search.removeSpace(listSpace(id));
    })
    .catch(() => undefined);
}

/** Tests: forget what was indexed. */
export function forgetIndexed(): void {
  indexed.clear();
}
