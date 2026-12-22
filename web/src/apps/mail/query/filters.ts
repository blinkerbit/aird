// The search options panel reads the typed query as a form and writes the same
// query back: the terms it knows (unread, starred, attachments, no tags, from,
// to, subject, words, a date, a size, a folder) become fields; everything else
// (OR groups, negations, other fields) stays as typed, in "other terms".
import type { QueryNode } from '@contracts/query';
import { addDays, fromISODate, toISODate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { IMPLIED_CMP, parseQuery, parseQueryDate, printTerm, quoteValue, type TermToken, type Token } from '@query';
import { MAIL_FIELD_NAMES } from './fields';
import { MENTION_VALUES } from './jmap';

export const DATE_PRESETS = ['any', 'today', '7d', '30d', '6m', '1y', 'custom'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

export const SIZE_CHOICES = ['any', 'larger', 'smaller'] as const;
export type SizeChoice = (typeof SIZE_CHOICES)[number];

export interface FilterForm {
  readonly unread: boolean;
  readonly starred: boolean;
  readonly attachment: boolean;
  readonly noTags: boolean;
  /** Mail that @mentions me (is:mentioned). */
  readonly mentions: boolean;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  /** Free words and "phrases", as typed. */
  readonly words: string;
  readonly date: DatePreset;
  /** Custom range, ISO days, both ends included; '' for open. */
  readonly after: string;
  readonly before: string;
  readonly size: SizeChoice;
  /** '5MB', '500k'. */
  readonly sizeValue: string;
  /** What follows in: (a role, a name or a path); '' for any folder. */
  readonly folder: string;
  /** Everything the form has no field for, as typed. */
  readonly rest: string;
}

export const EMPTY_FORM: FilterForm = {
  unread: false,
  starred: false,
  attachment: false,
  noTags: false,
  mentions: false,
  from: '',
  to: '',
  subject: '',
  words: '',
  date: 'any',
  after: '',
  before: '',
  size: 'any',
  sizeValue: '5MB',
  folder: '',
  rest: '',
};

type Term = Extract<QueryNode, { op: 'term' }>;
type Patch = { -readonly [K in keyof FilterForm]?: FilterForm[K] };

const AGE_PRESETS: Readonly<Record<string, DatePreset>> = { '7d': '7d', '1w': '7d', '30d': '30d', '1m': '30d', '6m': '6m', '1y': '1y', '12m': '1y' };
const PRESET_AGE: Readonly<Record<string, string>> = { '7d': '7d', '30d': '30d', '6m': '6m', '1y': '1y' };

/** Terms that stand on their own: outside brackets, not next to an OR. */
function plainTerms(tokens: readonly Token[]): TermToken[] {
  const out: TermToken[] = [];
  let depth = 0;
  tokens.forEach((token, index) => {
    if (token.kind === 'open') depth += 1;
    else if (token.kind === 'close') depth = Math.max(0, depth - 1);
    else if (token.kind === 'term' && depth === 0) {
      const before = tokens[index - 1];
      const after = tokens[index + 1];
      if (before?.kind !== 'or' && after?.kind !== 'or' && token.value !== '') out.push(token);
    }
  });
  return out;
}

const iso = (date: PlainDate | null): string => (date ? toISODate(date) : '');

const NO_TAGS = new Set(['notags', 'notag', 'nouserlabels', 'nolabels']);

/** The flag chip a term is, if it is one. */
function flagOf(field: string | null, value: string): Flag | null {
  if (field === 'is' && value === 'unread') return 'unread';
  if (field === 'is' && (value === 'starred' || value === 'flagged')) return 'starred';
  if (field === 'has' && value.startsWith('attach')) return 'attachment';
  if (field === 'has' && NO_TAGS.has(value)) return 'noTags';
  if (field === 'is' && MENTION_VALUES.has(value)) return 'mentions';
  return null;
}

type Flag = 'unread' | 'starred' | 'attachment' | 'noTags' | 'mentions';

function readFlag(flag: Flag, form: Patch): boolean {
  if (form[flag]) return false;
  form[flag] = true;
  return true;
}

function readText(key: 'from' | 'to' | 'subject' | 'folder', value: string, form: Patch): boolean {
  if (form[key] !== undefined) return false;
  form[key] = value;
  return true;
}

function readAge(value: string, form: Patch): boolean {
  const preset = AGE_PRESETS[value];
  if (!preset || form.date !== undefined) return false;
  form.date = preset;
  return true;
}

/** larger: and smaller: (and the other way round with < or >) as the size field. */
function readSize(token: TermToken, form: Patch): boolean {
  if (form.size !== undefined) return false;
  const below = token.cmp === '<' || token.cmp === '<=';
  const above = token.cmp === '>' || token.cmp === '>=';
  let size: SizeChoice;
  if (token.field === 'larger') size = below ? 'smaller' : 'larger';
  else size = above ? 'larger' : 'smaller';
  form.size = size;
  form.sizeValue = token.value;
  return true;
}

/** Fill in the field one term stands for; false when the form has none for it (or it is taken). */
function readTerm(token: TermToken, text: string, form: Patch, today: PlainDate): boolean {
  if (token.negated) return false;
  const value = token.value.toLowerCase();
  const flag = flagOf(token.field, value);
  if (flag) return readFlag(flag, form);
  switch (token.field) {
    case null: {
      const typed = text.slice(token.start, token.end);
      form.words = form.words ? `${form.words} ${typed}` : typed;
      return true;
    }
    case 'from':
    case 'to':
    case 'subject':
      return readText(token.field, token.value, form);
    case 'in':
      return readText('folder', token.value, form);
    case 'newer_than':
      return readAge(value, form);
    case 'after':
    case 'before':
    case 'on':
      return readDay(token, form, today);
    case 'larger':
    case 'smaller':
      return readSize(token, form);
    default:
      return false;
  }
}

/** The ends of a custom range one date term sets, or null when they are taken. */
function rangeOf(token: TermToken, day: PlainDate, form: Patch): Patch | null {
  if (token.field === 'on') return form.after || form.before ? null : { after: iso(day), before: iso(day) };
  if (token.field === 'after') return form.after ? null : { after: iso(token.cmp === '>' ? addDays(day, 1) : day) };
  return form.before ? null : { before: iso(token.cmp === '<=' ? day : addDays(day, -1)) };
}

/** after:, before: and on: as a custom range (after:today is the Today preset). */
function readDay(token: TermToken, form: Patch, today: PlainDate): boolean {
  if (form.date !== undefined && form.date !== 'custom') return false;
  const day = parseQueryDate(token.value, today);
  if (!day) return false;
  if (token.field === 'after' && token.value.toLowerCase() === 'today' && token.cmp === '>=' && form.date === undefined) {
    form.date = 'today';
    return true;
  }
  const range = rangeOf(token, day, form);
  if (!range) return false;
  Object.assign(form, range, { date: 'custom' });
  return true;
}

/** The text without the terms at these spans. */
function without(text: string, spans: readonly { start: number; end: number }[]): string {
  let out = text;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) out = `${out.slice(0, span.start).trimEnd()} ${out.slice(span.end).trimStart()}`;
  return out.trim().replace(/\s{2,}/g, ' ');
}

/** The query as the panel's fields. */
export function readFilters(text: string, today: PlainDate): FilterForm {
  const { tokens } = parseQuery(text, { fields: MAIL_FIELD_NAMES });
  const form: Patch = {};
  const used: TermToken[] = [];
  for (const token of plainTerms(tokens)) if (readTerm(token, text, form, today)) used.push(token);
  return { ...EMPTY_FORM, ...form, rest: without(text, used) };
}

const term = (field: string, value: string, cmp?: Term['cmp']): string => printTerm({ op: 'term', field, value, quoted: false, cmp: cmp ?? IMPLIED_CMP[field] ?? '=' });

function dateTerms(form: FilterForm): string[] {
  if (form.date === 'today') return [term('after', 'today')];
  const age = PRESET_AGE[form.date];
  if (age) return [term('newer_than', age)];
  if (form.date !== 'custom') return [];
  const after = fromISODate(form.after);
  const before = fromISODate(form.before);
  if (after && before && form.after === form.before) return [term('on', form.after)];
  return [...(after ? [term('after', form.after)] : []), ...(before ? [term('before', form.before, '<=')] : [])];
}

/** The query the panel's fields make, with the other terms kept as typed. */
export function writeFilters(form: FilterForm): string {
  const parts = [
    form.words.trim(),
    form.from.trim() ? term('from', form.from.trim()) : '',
    form.to.trim() ? term('to', form.to.trim()) : '',
    form.subject.trim() ? term('subject', form.subject.trim()) : '',
    form.unread ? 'is:unread' : '',
    form.starred ? 'is:starred' : '',
    form.attachment ? 'has:attachment' : '',
    form.noTags ? 'has:notags' : '',
    form.mentions ? 'is:mentioned' : '',
    ...dateTerms(form),
    form.size !== 'any' && form.sizeValue.trim() ? term(form.size, form.sizeValue.trim()) : '',
    form.folder.trim() ? `in:${quoteValue(form.folder.trim(), 'in')}` : '',
    form.rest.trim(),
  ];
  return parts.filter(Boolean).join(' ');
}

/** The query with a flag chip turned on or off (unread, starred, attachments, no tags, mentions me). */
export function toggleFlag(text: string, flag: Flag, on: boolean, today: PlainDate): string {
  const form = readFilters(text, today);
  return writeFilters({ ...form, [flag]: on });
}
