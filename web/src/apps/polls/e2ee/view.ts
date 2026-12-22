// A poll record as the page shows it: an end-to-end poll's question and
// option labels opened (sealed.ts). Plain records pass through unchanged.
// Opened polls go into the device's encrypted search (kind 'poll').
import type { DataRecord } from '@engine';
import { loadE2EE } from '@kit/e2ee/lib';
import { t } from '@shell';
import { LOCKED, looksSealed, optionField, pollSpace, QUESTION_FIELD, shown } from './sealed';

const indexed = new Set<string>();

function index(id: string, question: string, labels: readonly string[], at: number): void {
  const key = `${id}|${question}|${labels.join('|')}`;
  if (indexed.has(key) || !question) return;
  indexed.add(key);
  void loadE2EE()
    .then((lib) => lib.search.put({ id: `poll:${id}`, space: pollSpace(id), kind: 'poll', title: question, text: [question, ...labels].join('\n'), at, url: `/polls?id=${encodeURIComponent(id)}` }))
    .catch(() => indexed.delete(key));
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');
const isPlain = (value: unknown) => typeof value === 'string' && value !== '' && !looksSealed(value);

/**
 * An end-to-end poll whose question or a label is still readable on the
 * server: another member's device made the space's first key once everyone
 * was on, so the move at turn-on never sealed it. Its organizer's device seals
 * it (ui.tsx); until then it isn't shown as end-to-end.
 */
export function stillPlain(raw: Readonly<Record<string, unknown>>): boolean {
  if (raw['e2e'] !== true) return false;
  const options = Array.isArray(raw['options']) ? (raw['options'] as readonly Readonly<Record<string, unknown>>[]) : [];
  return isPlain(raw['question']) || options.some((option) => isPlain(option['label']));
}

export function openPoll(raw: DataRecord): DataRecord {
  const options = Array.isArray(raw['options']) ? (raw['options'] as readonly Readonly<Record<string, unknown>>[]) : [];
  const plain = stillPlain(raw);
  if (!looksSealed(raw['question']) && !options.some((option) => looksSealed(option['label']))) return plain ? { ...raw, plainLeft: true } : raw;
  const space = pollSpace(raw.id);
  const question = shown(space, QUESTION_FIELD, str(raw['question']));
  const opened = options.map((option) => ({ ...option, label: shown(space, optionField(str(option['id'])), str(option['label'])) }));
  const locked = question === LOCKED;
  if (question && !locked) {
    const at = Date.parse(str(raw['updatedAt']));
    index(raw.id, question, opened.map((option) => String(option.label)), Number.isFinite(at) ? at : Date.now());
  }
  return { ...raw, question: locked ? t('polls.e2ee.lockedQuestion') : question, options: opened, sealed: true, locked, ...(plain ? { plainLeft: true } : {}) };
}

/** A poll is gone: out of the device's search. */
export function unindexPoll(id: string): void {
  void loadE2EE()
    .then((lib) => lib.search.remove(`poll:${id}`))
    .catch(() => undefined);
}
