// The editor's form, and the card it makes. The form shows the common
// fields; everything else on the card (and the parts of each entry the form
// doesn't show) is carried over untouched, so editing never loses data.
import { addressForm, componentsFrom, countryCodeFor, type AddressForm } from './address';
import {
  composedName,
  newKey,
  ranked,
  type Address,
  type CardDraft,
  type CardFields,
  type NameComponent,
  type Organization,
  type PartialDate,
} from './card';
import { sameValue } from './patch';

export type EntryKindChoice = 'mobile' | 'work' | 'home' | 'other' | 'fax' | 'custom';

export interface EntryRow {
  /** The map key it came from; '' for a new row. */
  readonly key: string;
  readonly original: Readonly<Record<string, unknown>> | null;
  readonly value: string;
  readonly kind: EntryKindChoice;
  readonly label: string;
  /** The person changed the kind: contexts, features and label are rewritten. */
  readonly kindTouched: boolean;
}

export interface AddressRow {
  readonly key: string;
  readonly original: Address | null;
  readonly kind: EntryKindChoice;
  readonly label: string;
  readonly kindTouched: boolean;
  readonly countryCode: string;
  readonly fields: AddressForm;
}

export interface CardForm {
  readonly org: boolean;
  readonly full: string;
  readonly fullTouched: boolean;
  readonly prefix: string;
  readonly given: string;
  readonly middle: string;
  readonly surname: string;
  readonly suffix: string;
  readonly nickname: string;
  readonly company: string;
  readonly department: string;
  readonly jobTitle: string;
  readonly emails: readonly EntryRow[];
  readonly phones: readonly EntryRow[];
  readonly links: readonly EntryRow[];
  readonly addresses: readonly AddressRow[];
  readonly birthday: PartialDate | null;
  readonly anniversary: PartialDate | null;
  readonly pronouns: string;
  readonly note: string;
  readonly categories: readonly string[];
  readonly book: string;
}

interface Labelled {
  readonly contexts?: Readonly<Record<string, boolean>>;
  readonly features?: Readonly<Record<string, boolean>>;
  readonly label?: string;
}

export function kindOf(entry: Labelled): EntryKindChoice {
  if (entry.label?.trim()) return 'custom';
  if (entry.features?.fax) return 'fax';
  if (entry.features?.mobile) return 'mobile';
  if (entry.contexts?.work) return 'work';
  if (entry.contexts?.private) return 'home';
  return 'other';
}

export function kindFieldsFor(kind: EntryKindChoice, label: string): Record<string, unknown> {
  const fields: Record<EntryKindChoice, Record<string, unknown>> = {
    mobile: { features: { mobile: true } },
    fax: { features: { fax: true } },
    work: { contexts: { work: true } },
    home: { contexts: { private: true } },
    other: {},
    custom: label.trim() ? { label: label.trim() } : {},
  };
  return fields[kind];
}

function parts(card: CardFields | null, kind: string): string {
  return (card?.name?.components ?? [])
    .filter((part) => part.kind === kind)
    .map((part) => part.value)
    .join(' ');
}

function entryRows<T extends Labelled>(map: Readonly<Record<string, T>> | undefined, read: (entry: T) => string): EntryRow[] {
  return ranked(map).map(([key, entry]) => ({
    key,
    original: entry as unknown as Readonly<Record<string, unknown>>,
    value: read(entry),
    kind: kindOf(entry),
    label: entry.label ?? '',
    kindTouched: false,
  }));
}

function addressRows(card: CardFields | null): AddressRow[] {
  return ranked(card?.addresses).map(([key, address]) => {
    const fields = addressForm(address);
    return { key, original: address, kind: kindOf(address), label: address.label ?? '', kindTouched: false, countryCode: address.countryCode ?? countryCodeFor(fields.country), fields };
  });
}

function firstOf<T>(map: Readonly<Record<string, T>> | undefined, test: (item: T) => boolean = () => true): [string, T] | undefined {
  return Object.entries(map ?? {}).find(([, item]) => test(item));
}

function dateOf(card: CardFields | null, kind: string): PartialDate | null {
  const found = firstOf(card?.anniversaries, (item) => item.kind === kind && !('utc' in item.date));
  return found ? (found[1].date as PartialDate) : null;
}

export function emptyRow(kind: EntryKindChoice): EntryRow {
  return { key: '', original: null, value: '', kind, label: '', kindTouched: true };
}

export function emptyAddress(countryCode: string): AddressRow {
  return { key: '', original: null, kind: 'home', label: '', kindTouched: true, countryCode, fields: { street: '', extra: '', locality: '', region: '', postcode: '', country: '' } };
}

/** The form for a card (or for a new one, in `book`). */
export function formFromCard(card: CardFields | null, book: string): CardForm {
  const org = firstOf(card?.organizations);
  return {
    org: card?.kind === 'org',
    full: card?.name?.full ?? '',
    fullTouched: false,
    prefix: parts(card, 'title'),
    given: parts(card, 'given'),
    middle: parts(card, 'given2'),
    surname: parts(card, 'surname'),
    suffix: parts(card, 'generation'),
    nickname: firstOf(card?.nicknames)?.[1].name ?? '',
    company: org?.[1].name ?? '',
    department: org?.[1].units?.[0]?.name ?? '',
    jobTitle: firstOf(card?.titles)?.[1].name ?? '',
    emails: entryRows(card?.emails, (email) => email.address),
    phones: entryRows(card?.phones, (phone) => phone.number),
    links: entryRows(card?.links, (link) => link.uri),
    addresses: addressRows(card),
    birthday: dateOf(card, 'birth'),
    anniversary: dateOf(card, 'wedding'),
    pronouns: firstOf(card?.speakToAs?.pronouns)?.[1].pronouns ?? '',
    note: firstOf(card?.notes)?.[1].note ?? '',
    categories: Object.keys(card?.keywords ?? {}).filter((word) => card?.keywords?.[word]),
    book: Object.keys(card?.addressBookIds ?? {}).find((id) => card?.addressBookIds?.[id]) ?? book,
  };
}

const SHOWN_PARTS: readonly [string, 'prefix' | 'given' | 'middle' | 'surname' | 'suffix'][] = [
  ['title', 'prefix'],
  ['given', 'given'],
  ['given2', 'middle'],
  ['surname', 'surname'],
  ['generation', 'suffix'],
];

function nameFrom(form: CardForm, before: CardFields | null): CardFields['name'] {
  const old = formFromCard(before, '');
  const changed = SHOWN_PARTS.some(([, field]) => form[field] !== old[field]);
  let components: readonly NameComponent[] | undefined = before?.name?.components;
  if (changed && !form.org) {
    const kept = (before?.name?.components ?? []).filter((part) => !SHOWN_PARTS.some(([kind]) => kind === part.kind));
    const shown = SHOWN_PARTS.flatMap(([kind, field]) => {
      const value = form[field].trim();
      return value ? [{ kind, value }] : [];
    });
    components = [...shown, ...kept];
  }
  const autoFull = !before?.name?.full || before.name.full === composedName(before);
  let full = before?.name?.full ?? '';
  if (form.org || form.fullTouched) full = form.full.trim();
  else if (autoFull && changed) full = composedName({ name: { components: components ?? [] } });
  const name: Record<string, unknown> = { ...before?.name };
  if (full) name.full = full;
  else delete name.full;
  if (components?.length) {
    name.components = components;
    name.isOrdered ??= true;
  } else {
    delete name.components;
    delete name.isOrdered;
  }
  return Object.keys(name).length ? (name) : undefined;
}

function entryMap(rows: readonly EntryRow[], field: string, prefix: string): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    const value = row.value.trim();
    if (!value) continue;
    const base: Record<string, unknown> = { ...row.original, [field]: value };
    if (row.kindTouched) {
      delete base.contexts;
      delete base.features;
      delete base.label;
      Object.assign(base, kindFieldsFor(row.kind, row.label));
    }
    out[row.key || newKey(prefix, out)] = base;
  }
  return Object.keys(out).length ? out : undefined;
}

function addressMap(rows: readonly AddressRow[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    if (!Object.values(row.fields).some((value) => value.trim())) continue;
    const components = componentsFrom(row.fields, row.original ?? undefined);
    const base: Record<string, unknown> = { ...row.original, components };
    if (!sameValue(components, row.original?.components)) delete base.full;
    if (row.countryCode) base.countryCode = row.countryCode;
    else delete base.countryCode;
    if (row.kindTouched) {
      delete base.contexts;
      delete base.label;
      Object.assign(base, kindFieldsFor(row.kind === 'mobile' || row.kind === 'fax' ? 'other' : row.kind, row.label));
    }
    out[row.key || newKey('a', out)] = base;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Set the first entry of a map to `value`, keeping the rest; '' removes that entry. */
function firstEntry<T extends object>(map: Readonly<Record<string, T>> | undefined, prefix: string, make: (old: T | undefined) => T | null): Record<string, T> | undefined {
  const out: Record<string, T> = { ...map };
  const [key] = Object.keys(out);
  const next = make(key === undefined ? undefined : out[key]);
  const target = key ?? newKey(prefix, out);
  if (next) out[target] = next;
  else delete out[target];
  return Object.keys(out).length ? out : undefined;
}

function setDate(card: Record<string, unknown>, kind: string, date: PartialDate | null): void {
  const map: Record<string, Record<string, unknown>> = { ...(card.anniversaries as Record<string, Record<string, unknown>> | undefined) };
  const key = Object.keys(map).find((id) => map[id]?.kind === kind && !('utc' in ((map[id]?.date as object | undefined) ?? {})));
  const before = key ? (map[key]?.date as PartialDate | undefined) : undefined;
  if (!date) {
    if (key) delete map[key];
  } else if (!sameValue(stripType(before), stripType(date))) {
    map[key ?? newKey('d', map)] = { ...(key ? map[key] : { kind }), date: { '@type': 'PartialDate', ...stripType(date) } };
  }
  setOrDrop(card, 'anniversaries', map);
}

function stripType(date: PartialDate | undefined): PartialDate | undefined {
  if (!date) return undefined;
  const { year, month, day } = date;
  return { ...(year ? { year } : {}), ...(month ? { month } : {}), ...(day ? { day } : {}) };
}

function setOrDrop(card: Record<string, unknown>, field: string, value: unknown): void {
  const empty = value === undefined || value === null || (typeof value === 'object' && Object.keys(value).length === 0);
  if (empty) delete card[field];
  else card[field] = value;
}

function setWork(card: Record<string, unknown>, form: CardForm, before: CardFields | null): void {
  if (!form.org) {
    setOrDrop(
      card,
      'organizations',
      firstEntry(before?.organizations, 'o', (old) => {
        if (!form.company.trim() && !form.department.trim()) return null;
        const units = form.department.trim() ? [{ name: form.department.trim() }, ...(old?.units ?? []).slice(1)] : (old?.units ?? []).slice(1);
        const next: Organization = { ...old, name: form.company.trim(), units };
        if (!units.length) delete (next as { units?: unknown }).units;
        return next;
      }),
    );
  }
  setOrDrop(
    card,
    'titles',
    firstEntry(before?.titles, 't', (old) => (form.jobTitle.trim() ? { kind: 'title', ...old, name: form.jobTitle.trim() } : null)),
  );
}

function setAbout(card: Record<string, unknown>, form: CardForm, before: CardFields | null): void {
  setOrDrop(
    card,
    'nicknames',
    firstEntry(before?.nicknames, 'k', (old) => (form.nickname.trim() ? { ...old, name: form.nickname.trim() } : null)),
  );
  setOrDrop(
    card,
    'notes',
    firstEntry(before?.notes, 'n', (old) => (form.note.trim() ? { ...old, note: form.note.trim() } : null)),
  );
  const pronouns = firstEntry(before?.speakToAs?.pronouns, 'p', (old) => (form.pronouns.trim() ? { ...old, pronouns: form.pronouns.trim() } : null));
  const speak: Record<string, unknown> = { ...before?.speakToAs };
  setOrDrop(speak, 'pronouns', pronouns);
  setOrDrop(card, 'speakToAs', speak);
  setOrDrop(card, 'keywords', Object.fromEntries(form.categories.map((word) => [word, true])));
}

/** The card the form describes, built on `before` so nothing it doesn't show is lost. */
export function cardFromForm(form: CardForm, before: CardDraft | null): CardDraft {
  const card: Record<string, unknown> = { ...(before ?? { '@type': 'Card', version: '1.0' }) };
  if (form.org) card.kind = 'org';
  else if (before?.kind === 'org') card.kind = 'individual';
  setOrDrop(card, 'name', nameFrom(form, before));
  setWork(card, form, before);
  setOrDrop(card, 'emails', entryMap(form.emails, 'address', 'e'));
  setOrDrop(card, 'phones', entryMap(form.phones, 'number', 'p'));
  setOrDrop(card, 'links', entryMap(form.links, 'uri', 'l'));
  setOrDrop(card, 'addresses', addressMap(form.addresses));
  setDate(card, 'birth', form.birthday);
  setDate(card, 'wedding', form.anniversary);
  setAbout(card, form, before);
  const books = before?.addressBookIds ?? {};
  if (form.book && books[form.book] !== true) card.addressBookIds = { [form.book]: true };
  return card;
}

export interface FormErrors {
  readonly name: string | null;
  /** Index of each email row that isn't an address. */
  readonly emails: ReadonlySet<number>;
}

/** What's wrong with the form; `messages` gives the texts. */
export function formErrors(form: CardForm, messages: { readonly nameNeeded: string }): FormErrors {
  const named = [form.full, form.given, form.surname, form.middle, form.company, form.nickname].some((value) => value.trim()) || form.emails.some((row) => row.value.trim()) || form.phones.some((row) => row.value.trim());
  const emails = new Set<number>();
  form.emails.forEach((row, index) => {
    const value = row.value.trim();
    if (value && !/^[^\s@]+@[^\s@]+$/u.test(value)) emails.add(index);
  });
  return { name: named ? null : messages.nameNeeded, emails };
}
