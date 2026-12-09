// What a search box understands: its fields, their labels, and the kind of
// value each takes (which decides what is suggested while typing).
import type { CommonField } from '@contracts/query';
import type { IconName, MessageKey } from '@contracts/ui';

export type ValueKind =
  /** Words or a "phrase". */
  | 'text'
  /** A name or address; suggestions come from the section (people search). */
  | 'person'
  /** A day: 2026-01-31, 31 Jan, yesterday. */
  | 'date'
  /** How long ago: 7d, 2w, 3m, 1y. */
  | 'age'
  /** 5MB, 500k. */
  | 'size'
  /** One of a fixed list (is:unread). */
  | 'choice'
  /** A tag name; suggestions come from the section. */
  | 'tag'
  /** A folder, mailbox or list; suggestions come from the section. */
  | 'place';

export interface Choice {
  readonly value: string;
  readonly label: MessageKey;
  readonly icon?: IconName;
}

export interface FieldDef {
  /** As typed, lower case: 'from'. */
  readonly name: string;
  readonly label: MessageKey;
  readonly kind: ValueKind;
  readonly icon?: IconName;
  /** For 'choice' fields. */
  readonly choices?: readonly Choice[];
  /** Offered in the Filters menu (default true). */
  readonly menu?: boolean;
}

const person = (name: string, label: MessageKey): FieldDef => ({ name, label, kind: 'person', icon: 'user' });

/** The common fields' definitions. Sections add choices (is:, has:, type:) and their own fields. */
export const COMMON_FIELD_DEFS: Readonly<Record<CommonField, FieldDef>> = {
  from: person('from', 'core.query.field.from'),
  to: person('to', 'core.query.field.to'),
  cc: { ...person('cc', 'core.query.field.cc'), menu: false },
  bcc: { ...person('bcc', 'core.query.field.bcc'), menu: false },
  subject: { name: 'subject', label: 'core.query.field.subject', kind: 'text', icon: 'file-text' },
  body: { name: 'body', label: 'core.query.field.body', kind: 'text', icon: 'file-text', menu: false },
  is: { name: 'is', label: 'core.query.field.is', kind: 'choice', icon: 'check' },
  has: { name: 'has', label: 'core.query.field.has', kind: 'choice', icon: 'paperclip' },
  in: { name: 'in', label: 'core.query.field.in', kind: 'place', icon: 'folder' },
  tag: { name: 'tag', label: 'core.query.field.tag', kind: 'tag', icon: 'tag' },
  before: { name: 'before', label: 'core.query.field.before', kind: 'date', icon: 'calendar' },
  after: { name: 'after', label: 'core.query.field.after', kind: 'date', icon: 'calendar' },
  on: { name: 'on', label: 'core.query.field.on', kind: 'date', icon: 'calendar' },
  older_than: { name: 'older_than', label: 'core.query.field.older_than', kind: 'age', icon: 'history', menu: false },
  newer_than: { name: 'newer_than', label: 'core.query.field.newer_than', kind: 'age', icon: 'history' },
  larger: { name: 'larger', label: 'core.query.field.larger', kind: 'size', icon: 'arrow-up-down' },
  smaller: { name: 'smaller', label: 'core.query.field.smaller', kind: 'size', icon: 'arrow-up-down', menu: false },
  header: { name: 'header', label: 'core.query.field.header', kind: 'text', menu: false },
  filename: { name: 'filename', label: 'core.query.field.filename', kind: 'text', icon: 'paperclip' },
  type: { name: 'type', label: 'core.query.field.type', kind: 'choice', icon: 'file' },
  owner: person('owner', 'core.query.field.owner'),
  with: person('with', 'core.query.field.with'),
};

/**
 * Common fields by name, with a section's additions:
 *   commonFields(['from', 'to', 'is'], { is: { choices: [{ value: 'unread', label: 'mail.query.unread' }] } })
 */
export function commonFields(names: readonly CommonField[], extra: Partial<Record<CommonField, Partial<FieldDef>>> = {}): FieldDef[] {
  return names.map((name) => ({ ...COMMON_FIELD_DEFS[name], ...extra[name] }));
}

export function fieldNamed(fields: readonly FieldDef[], name: string | null): FieldDef | null {
  return name === null ? null : (fields.find((field) => field.name === name) ?? null);
}
