// What to offer while someone types a query: field names for a word being
// typed ('fr' → from:), and values for the field the caret is in (is:un →
// unread). Values that need a lookup (people, tags, folders) come from the
// section's suggester.
import type { IconName } from '@contracts/ui';
import { t } from '@lib/i18n';
import { formatDate, toISODate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { fieldNamed } from './fields';
import type { FieldDef } from './fields';
import type { TermToken, Token } from './parse';
import { quoteValue } from './print';
import { parseAge, parseQueryDate, parseSize } from './values';

export interface ValueSuggestion {
  /** What goes after field: (quoted when it needs to be). */
  readonly value: string;
  /** Shown instead of the value: a name for an address, a label for a choice. */
  readonly label?: string;
  /** Shown after the label, quieter. */
  readonly detail?: string;
  readonly icon?: IconName;
}

/** Values for a field from the section: people, tags, folders. */
export type ValueSuggester = (field: FieldDef, prefix: string, signal: AbortSignal) => Promise<readonly ValueSuggestion[]>;

export type Suggestion =
  | { readonly kind: 'field'; readonly field: FieldDef; readonly from: number; readonly to: number }
  | { readonly kind: 'value'; readonly field: FieldDef; readonly value: ValueSuggestion; readonly from: number; readonly to: number };

export interface CaretContext {
  /** The term the caret is in or just after, if any. */
  readonly token: TermToken | null;
  /** That term's field, when it has a known one. */
  readonly field: FieldDef | null;
  /** The value typed so far (up to the caret). */
  readonly prefix: string;
}

const MAX_FIELDS = 6;
const SIZES = ['1MB', '5MB', '10MB', '25MB'];
const AGES = ['1d', '7d', '1m', '1y'];

export function caretContext(text: string, tokens: readonly Token[], caret: number, fields: readonly FieldDef[]): CaretContext {
  const token = tokens.find((one): one is TermToken => one.kind === 'term' && one.start < caret && caret <= one.end) ?? null;
  if (!token) return { token: null, field: null, prefix: '' };
  const field = fieldNamed(fields, token.field);
  const valueFrom = token.quoted ? token.valueStart + 1 : token.valueStart;
  const prefix = field ? text.slice(valueFrom, Math.max(valueFrom, caret)).replace(/"$/, '') : token.value;
  return { token, field, prefix };
}

const lower = (text: string) => text.toLocaleLowerCase();

function fieldSuggestions(context: CaretContext, fields: readonly FieldDef[]): Suggestion[] {
  const { token } = context;
  if (!token || token.field !== null || token.quoted) return [];
  const word = lower(token.value);
  if (!word || word.includes(':')) return [];
  const from = token.negated ? token.start + 1 : token.start;
  return fields
    .filter((field) => field.name.startsWith(word) || lower(t(field.label)).startsWith(word))
    .slice(0, MAX_FIELDS)
    .map((field) => ({ kind: 'field', field, from, to: token.end }));
}

function dateValues(prefix: string, today: PlainDate | undefined): readonly ValueSuggestion[] {
  if (!prefix) return [{ value: 'today', label: t('core.date.today') }, { value: 'yesterday', label: t('core.query.yesterday') }];
  const date = parseQueryDate(prefix, today);
  return date ? [{ value: toISODate(date), label: formatDate(date), icon: 'calendar' }] : [];
}

function startsWith(values: readonly string[], prefix: string): ValueSuggestion[] {
  return values.filter((value) => lower(value).startsWith(lower(prefix))).map((value) => ({ value }));
}

/** Values that need no lookup; null when the field's values come from the section. */
export function localValues(field: FieldDef, prefix: string, today?: PlainDate): readonly ValueSuggestion[] | null {
  switch (field.kind) {
    case 'choice': {
      const typed = lower(prefix);
      return (field.choices ?? [])
        .filter((choice) => choice.value.startsWith(typed) || lower(t(choice.label)).startsWith(typed))
        .map((choice) => ({ value: choice.value, label: t(choice.label), ...(choice.icon ? { icon: choice.icon } : {}) }));
    }
    case 'date':
      return dateValues(prefix, today);
    case 'size':
      return parseSize(prefix) !== null && !SIZES.includes(prefix) ? [{ value: prefix }] : startsWith(SIZES, prefix);
    case 'age':
      return parseAge(prefix) ? [] : startsWith(AGES, prefix);
    case 'text':
      return [];
    default:
      return null;
  }
}

/** Field names for the word at the caret, or values for the field it is in. */
export function suggestionsAt(context: CaretContext, fields: readonly FieldDef[], today?: PlainDate): { items: Suggestion[]; lookup: boolean } {
  const { token, field, prefix } = context;
  if (!token) return { items: [], lookup: false };
  if (!field) return { items: fieldSuggestions(context, fields), lookup: false };
  const values = localValues(field, prefix, today);
  if (values === null) return { items: [], lookup: true };
  return { items: values.map((value) => ({ kind: 'value', field, value, from: token.valueStart, to: token.end })), lookup: false };
}

export function valueSuggestions(context: CaretContext, values: readonly ValueSuggestion[]): Suggestion[] {
  const { token, field } = context;
  if (!token || !field) return [];
  return values.map((value) => ({ kind: 'value', field, value, from: token.valueStart, to: token.end }));
}

/** The text with a suggestion taken, and where the caret goes. */
export function applySuggestion(text: string, suggestion: Suggestion): { text: string; caret: number } {
  const before = text.slice(0, suggestion.from);
  const after = text.slice(suggestion.to);
  if (suggestion.kind === 'field') {
    const inserted = `${suggestion.field.name}:`;
    return { text: before + inserted + after, caret: before.length + inserted.length };
  }
  const inserted = quoteValue(suggestion.value.value, suggestion.field.name);
  const gap = after.startsWith(' ') ? '' : ' ';
  return { text: before + inserted + gap + after, caret: before.length + inserted.length + 1 };
}
