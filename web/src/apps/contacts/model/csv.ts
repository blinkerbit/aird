// CSV import and export. Google Contacts (old and new columns) and Outlook
// exports are recognised by their headers; anything else is mapped by hand,
// column by column. Exports use Google's columns, which Google, Outlook and
// Apple all read.
import { countryCodeFor } from './address';
import { cardName, composedName, keywordsOf, newUid, ranked, values, type AddressComponent, type CardDraft, type CardFields, type Flags, type PartialDate } from './card';
import { compact } from './vcard';

// ── CSV text ───────────────────────────────────────────────────────────────

function detectDelimiter(text: string): string {
  const firstLine = text.slice(0, Math.max(0, text.search(/\r?\n/u)) || text.length);
  let best = ',';
  let bestCount = 0;
  for (const candidate of [',', ';', '\t']) {
    const count = firstLine.split(candidate).length - 1;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

class CsvReader {
  readonly rows: string[][] = [];
  #row: string[] = [];
  #value = '';
  #quoted = false;

  constructor(readonly delimiter: string) {}

  /** Reads one character; returns how many extra characters it used. */
  read(char: string, next: string | undefined): number {
    if (this.#quoted) return this.#inQuotes(char, next);
    if (char === '"' && this.#value === '') this.#quoted = true;
    else if (char === this.delimiter) this.#endCell();
    else if (char === '\n' || char === '\r') {
      this.endRow();
      return char === '\r' && next === '\n' ? 1 : 0;
    } else this.#value += char;
    return 0;
  }

  #inQuotes(char: string, next: string | undefined): number {
    if (char !== '"') this.#value += char;
    else if (next === '"') {
      this.#value += '"';
      return 1;
    } else this.#quoted = false;
    return 0;
  }

  #endCell(): void {
    this.#row.push(this.#value);
    this.#value = '';
  }

  endRow(): void {
    if (!this.#row.length && this.#value === '') return;
    this.#endCell();
    if (this.#row.some((cell) => cell.trim() !== '')) this.rows.push(this.#row);
    this.#row = [];
  }
}

/** Rows of fields (RFC 4180: quotes, doubled quotes, line breaks inside quotes). */
export function parseCsv(text: string, delimiter = detectDelimiter(text)): string[][] {
  const reader = new CsvReader(delimiter);
  const source = text.replace(/^\uFEFF/u, '');
  for (let index = 0; index < source.length; index++) index += reader.read(source[index] ?? '', source[index + 1]);
  reader.endRow();
  return reader.rows;
}

function csvCell(value: string): string {
  return /[",\r\n]/u.test(value) || value.startsWith(' ') || value.endsWith(' ') ? `"${value.replaceAll('"', '""')}"` : value;
}

export function toCsv(rows: readonly (readonly string[])[]): string {
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

// ── Mapping columns to fields ──────────────────────────────────────────────

export const CSV_FIELDS = [
  'ignore',
  'fullName',
  'given',
  'middle',
  'surname',
  'prefix',
  'suffix',
  'nickname',
  'company',
  'department',
  'jobTitle',
  'email',
  'phone',
  'website',
  'im',
  'street',
  'extra',
  'pobox',
  'city',
  'region',
  'postcode',
  'country',
  'addressFull',
  'label',
  'birthday',
  'anniversary',
  'notes',
  'categories',
] as const;

export type CsvField = (typeof CSV_FIELDS)[number];

/** Where one column goes. */
export interface CsvTarget {
  readonly field: CsvField;
  /** Columns with the same slot make one entry ("E-mail 2", Outlook's "Business" address). */
  readonly slot?: string;
  /** Fixed kind words for the slot: 'work', 'home', 'mobile', 'fax', 'pager'. */
  readonly kind?: string;
}

export type CsvFormat = 'google' | 'outlook' | 'generic';

export interface CsvMapping {
  readonly format: CsvFormat;
  readonly columns: readonly CsvTarget[];
}

const IGNORE: CsvTarget = { field: 'ignore' };

const SIMPLE_HEADERS: Readonly<Record<string, CsvTarget>> = {
  name: { field: 'fullName' },
  'full name': { field: 'fullName' },
  'display name': { field: 'fullName' },
  'first name': { field: 'given' },
  'given name': { field: 'given' },
  'middle name': { field: 'middle' },
  'additional name': { field: 'middle' },
  'last name': { field: 'surname' },
  'family name': { field: 'surname' },
  surname: { field: 'surname' },
  'name prefix': { field: 'prefix' },
  title: { field: 'prefix' },
  'name suffix': { field: 'suffix' },
  suffix: { field: 'suffix' },
  nickname: { field: 'nickname' },
  'organization name': { field: 'company' },
  'organization title': { field: 'jobTitle' },
  'organization department': { field: 'department' },
  company: { field: 'company' },
  organization: { field: 'company' },
  organisation: { field: 'company' },
  department: { field: 'department' },
  'job title': { field: 'jobTitle' },
  birthday: { field: 'birthday' },
  anniversary: { field: 'anniversary' },
  notes: { field: 'notes' },
  note: { field: 'notes' },
  labels: { field: 'categories' },
  'group membership': { field: 'categories' },
  categories: { field: 'categories' },
  email: { field: 'email', slot: 'email' },
  'e-mail': { field: 'email', slot: 'email' },
  'email address': { field: 'email', slot: 'email' },
  'e-mail address': { field: 'email', slot: 'email-1', kind: '' },
  'e-mail 2 address': { field: 'email', slot: 'email-2' },
  'e-mail 3 address': { field: 'email', slot: 'email-3' },
  phone: { field: 'phone', slot: 'phone' },
  'phone number': { field: 'phone', slot: 'phone' },
  mobile: { field: 'phone', slot: 'mobile', kind: 'mobile' },
  'mobile phone': { field: 'phone', slot: 'mobile', kind: 'mobile' },
  'home phone': { field: 'phone', slot: 'home-phone', kind: 'home' },
  'home phone 2': { field: 'phone', slot: 'home-phone-2', kind: 'home' },
  'business phone': { field: 'phone', slot: 'work-phone', kind: 'work' },
  'business phone 2': { field: 'phone', slot: 'work-phone-2', kind: 'work' },
  'other phone': { field: 'phone', slot: 'other-phone' },
  'primary phone': { field: 'phone', slot: 'primary-phone', kind: 'pref' },
  'company main phone': { field: 'phone', slot: 'company-phone', kind: 'work' },
  'car phone': { field: 'phone', slot: 'car-phone', kind: 'mobile' },
  pager: { field: 'phone', slot: 'pager', kind: 'pager' },
  'business fax': { field: 'phone', slot: 'work-fax', kind: 'work fax' },
  'home fax': { field: 'phone', slot: 'home-fax', kind: 'home fax' },
  'other fax': { field: 'phone', slot: 'other-fax', kind: 'fax' },
  'web page': { field: 'website', slot: 'web' },
  'personal web page': { field: 'website', slot: 'web-home', kind: 'home' },
  website: { field: 'website', slot: 'web' },
  'im address': { field: 'im', slot: 'im' },
  street: { field: 'street', slot: 'address' },
  address: { field: 'addressFull', slot: 'address' },
  city: { field: 'city', slot: 'address' },
  state: { field: 'region', slot: 'address' },
  region: { field: 'region', slot: 'address' },
  'postal code': { field: 'postcode', slot: 'address' },
  'zip code': { field: 'postcode', slot: 'address' },
  zip: { field: 'postcode', slot: 'address' },
  country: { field: 'country', slot: 'address' },
};

const ADDRESS_PARTS: Readonly<Record<string, CsvField>> = {
  street: 'street',
  'street 2': 'extra',
  'street 3': 'extra',
  city: 'city',
  state: 'region',
  region: 'region',
  'postal code': 'postcode',
  'country/region': 'country',
  country: 'country',
  'po box': 'pobox',
  'extended address': 'extra',
  formatted: 'addressFull',
  'address pobox': 'pobox',
};

const NUMBERED_FIELDS: Readonly<Record<string, Readonly<Record<string, CsvField>>>> = {
  'e-mail': { value: 'email', label: 'label', type: 'label' },
  phone: { value: 'phone', label: 'label', type: 'label' },
  website: { value: 'website', label: 'label', type: 'label' },
  im: { value: 'im', label: 'label', type: 'label', service: 'label' },
  organization: { name: 'company', title: 'jobTitle', department: 'department', type: 'label' },
  event: { value: 'anniversary', label: 'label', type: 'label' },
  address: { ...ADDRESS_PARTS, label: 'label', type: 'label' },
};

/** Google's numbered columns: "E-mail 2 - Value", "Address 1 - City". */
function numberedTarget(header: string): CsvTarget | null {
  const match = /^([a-z-]+) (\d+) - ([a-z/ ]+)$/u.exec(header);
  if (!match) return null;
  const [, family = '', number = '', part = ''] = match;
  const field = NUMBERED_FIELDS[family]?.[part];
  return field ? { field, slot: `${family}-${number}` } : null;
}

/** Outlook's address columns: "Business Street", "Home Postal Code", "Other Country/Region". */
function outlookAddressTarget(header: string): CsvTarget | null {
  const match = /^(business|home|other) (street(?: \d)?|city|state|postal code|country\/region|po box|address pobox)$/u.exec(header);
  if (!match) return null;
  const [, where = '', part = ''] = match;
  const field = ADDRESS_PARTS[part];
  const kind = { business: 'work', home: 'home', other: '' }[where] ?? '';
  return field ? { field, slot: `${where}-address`, kind } : null;
}

export function targetForHeader(header: string): CsvTarget {
  const key = header.trim().toLowerCase().replace(/\s+/gu, ' ');
  return SIMPLE_HEADERS[key] ?? numberedTarget(key) ?? outlookAddressTarget(key) ?? IGNORE;
}

function formatOf(headers: readonly string[]): CsvFormat {
  const lower = new Set(headers.map((header) => header.trim().toLowerCase()));
  if (lower.has('e-mail 1 - value') || lower.has('group membership') || lower.has('labels')) return 'google';
  if (lower.has('e-mail address') || lower.has('business street') || lower.has('mobile phone')) return 'outlook';
  return 'generic';
}

/** The mapping guessed from a header row. */
export function guessMapping(headers: readonly string[]): CsvMapping {
  return { format: formatOf(headers), columns: headers.map(targetForHeader) };
}

/** True when the mapping brings in something to call a contact by. */
export function mappingNames(mapping: CsvMapping): boolean {
  const naming = new Set<CsvField>(['fullName', 'given', 'surname', 'company', 'email', 'phone', 'nickname']);
  return mapping.columns.some((target) => naming.has(target.field));
}

// ── Rows to cards ──────────────────────────────────────────────────────────

interface Slot {
  readonly fields: Map<CsvField, string[]>;
  kinds: string;
}

function addTo(map: Map<CsvField, string[]>, field: CsvField, value: string): void {
  map.set(field, [...(map.get(field) ?? []), value]);
}

function first(map: Map<CsvField, string[]>, field: CsvField): string {
  return (map.get(field) ?? []).find(Boolean) ?? '';
}

interface KindInfo {
  readonly contexts?: Flags;
  readonly features?: Flags;
  readonly pref?: number;
  readonly label?: string;
}

const KIND_WORDS: Readonly<Record<string, { readonly context?: string; readonly feature?: string }>> = {
  work: { context: 'work' },
  business: { context: 'work' },
  home: { context: 'private' },
  personal: { context: 'private' },
  private: { context: 'private' },
  mobile: { feature: 'mobile' },
  cell: { feature: 'mobile' },
  fax: { feature: 'fax' },
  pager: { feature: 'pager' },
  other: {},
};

/** "* Work", "Mobile", "Home Fax" to contexts, phone features and a preferred mark; other words stay a label. */
export function kindInfo(text: string): KindInfo {
  const contexts: Record<string, boolean> = {};
  const features: Record<string, boolean> = {};
  let pref: number | undefined;
  const rest: string[] = [];
  for (const word of text.trim().split(/\s+/u)) {
    const lower = word.toLowerCase();
    const known = KIND_WORDS[lower];
    if (word === '*' || lower === 'pref') pref = 1;
    else if (known) {
      if (known.context) contexts[known.context] = true;
      if (known.feature) features[known.feature] = true;
    } else if (word) rest.push(word.replace(/^\*/u, ''));
  }
  return compact({ contexts, features, pref, label: rest.join(' ') || undefined });
}

/** A date as written in exports: 1990-05-17, --05-17, 5/17/1990, 17.05.1990. */
export function parseLooseDate(text: string): PartialDate | null {
  const value = text.trim();
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})/u.exec(value);
  if (match) return dateOf(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^--(\d{1,2})-(\d{1,2})$/u.exec(value);
  if (match) return dateOf(0, Number(match[1]), Number(match[2]));
  match = /^(\d{1,2})([/.])(\d{1,2})\2(\d{2,4})$/u.exec(value);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[3]);
  let year = Number(match[4]);
  if (year > 0 && year < 100) year += year > 30 ? 1900 : 2000;
  // "17.05.1990" and "17/05/1990" put the day first; Outlook's "5/17/1990" the month.
  const dayFirst = match[2] === '.' || a > 12;
  return dayFirst ? dateOf(year, b, a) : dateOf(year, a, b);
}

function dateOf(year: number, month: number, day: number): PartialDate | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return year > 0 ? { '@type': 'PartialDate', year, month, day } : { '@type': 'PartialDate', month, day };
}

function categoriesFrom(text: string): string[] {
  const parts = text.includes(':::') ? text.split(':::') : text.split(/[;,]/u);
  return parts.map((part) => part.trim()).filter((part) => part && !part.startsWith('*') && part.toLowerCase() !== 'mycontacts');
}

interface Collected {
  readonly card: Map<CsvField, string[]>;
  readonly slots: Map<string, Slot>;
}

function collect(row: readonly string[], mapping: CsvMapping): Collected {
  const card = new Map<CsvField, string[]>();
  const slots = new Map<string, Slot>();
  mapping.columns.forEach((target, index) => {
    const value = (row[index] ?? '').trim();
    if (!value || target.field === 'ignore') return;
    if (!target.slot) {
      addTo(card, target.field, value);
      return;
    }
    const slot = slots.get(target.slot) ?? { fields: new Map(), kinds: target.kind ?? '' };
    slots.set(target.slot, slot);
    if (target.field === 'label') slot.kinds = `${slot.kinds} ${value}`.trim();
    else addTo(slot.fields, target.field, value);
  });
  return { card, slots };
}

const ADDRESS_FIELDS: readonly CsvField[] = ['street', 'extra', 'pobox', 'city', 'region', 'postcode', 'country', 'addressFull'];
const COMPONENT_KIND: Partial<Record<CsvField, string>> = {
  pobox: 'postOfficeBox',
  extra: 'apartment',
  street: 'name',
  city: 'locality',
  region: 'region',
  postcode: 'postcode',
  country: 'country',
};

class CardMaker {
  readonly card: Record<string, unknown> = { '@type': 'Card', version: '1.0' };
  readonly #counters = new Map<string, number>();

  add(map: string, prefix: string, value: Readonly<Record<string, unknown>>): void {
    const next = (this.#counters.get(map) ?? 0) + 1;
    this.#counters.set(map, next);
    this.card[map] = { ...(this.card[map] as object | undefined), [`${prefix}${next}`]: compact(value) };
  }
}

function splitMany(text: string): string[] {
  return text
    .split(':::')
    .map((part) => part.trim())
    .filter(Boolean);
}

function addSlotContacts(maker: CardMaker, slot: Slot, kind: KindInfo): void {
  const common = compact({ contexts: kind.contexts, pref: kind.pref, label: kind.label });
  for (const address of (slot.fields.get('email') ?? []).flatMap(splitMany)) maker.add('emails', 'e', { address, ...common });
  for (const number of (slot.fields.get('phone') ?? []).flatMap(splitMany)) maker.add('phones', 'p', { number, ...common, features: kind.features });
  for (const uri of slot.fields.get('website') ?? []) maker.add('links', 'l', { uri, ...common });
  for (const user of slot.fields.get('im') ?? []) maker.add('onlineServices', 's', { user, service: kind.label, contexts: kind.contexts });
  addSlotAddress(maker, slot, common);
}

function addSlot(maker: CardMaker, slot: Slot): void {
  addSlotContacts(maker, slot, kindInfo(slot.kinds));
  addSlotWork(maker, slot);
  for (const text of slot.fields.get('anniversary') ?? []) {
    const date = parseLooseDate(text);
    if (date) maker.add('anniversaries', 'd', { ...eventKind(slot.kinds), date });
  }
}

function eventKind(label: string): { kind: string; label?: string } {
  if (/birth/iu.test(label)) return { kind: 'birth' };
  if (!label || /anniv|wedding/iu.test(label)) return { kind: 'wedding' };
  return { kind: 'other', label };
}

function addSlotAddress(maker: CardMaker, slot: Slot, common: Readonly<Record<string, unknown>>): void {
  if (!ADDRESS_FIELDS.some((field) => first(slot.fields, field))) return;
  const components: AddressComponent[] = [];
  for (const field of ADDRESS_FIELDS) {
    const kind = COMPONENT_KIND[field];
    const value = (slot.fields.get(field) ?? []).join(' ').trim();
    if (kind && value) components.push({ kind, value });
  }
  const full = first(slot.fields, 'addressFull');
  maker.add('addresses', 'a', { components, full: components.length ? undefined : full, countryCode: countryCodeFor(first(slot.fields, 'country')) || undefined, ...common });
}

function addSlotWork(maker: CardMaker, slot: Slot): void {
  const company = first(slot.fields, 'company');
  const department = first(slot.fields, 'department');
  const title = first(slot.fields, 'jobTitle');
  if (company || department) maker.add('organizations', 'o', { name: company, units: department ? [{ name: department }] : undefined });
  if (title) maker.add('titles', 't', { name: title, kind: 'title' });
}

function addName(maker: CardMaker, fields: Map<CsvField, string[]>): void {
  const parts: [string, CsvField][] = [
    ['title', 'prefix'],
    ['given', 'given'],
    ['given2', 'middle'],
    ['surname', 'surname'],
    ['generation', 'suffix'],
  ];
  const components = parts.flatMap(([kind, field]) => (first(fields, field) ? [{ kind, value: first(fields, field) }] : []));
  const full = first(fields, 'fullName');
  if (components.length || full) maker.card.name = compact({ full: full || undefined, components: components.length ? components : undefined, isOrdered: components.length ? true : undefined });
}

function addCardFields(maker: CardMaker, fields: Map<CsvField, string[]>): void {
  addName(maker, fields);
  for (const nick of fields.get('nickname') ?? []) maker.add('nicknames', 'k', { name: nick });
  addSlotWork(maker, { fields, kinds: '' });
  for (const text of fields.get('birthday') ?? []) {
    const date = parseLooseDate(text);
    if (date) maker.add('anniversaries', 'd', { kind: 'birth', date });
  }
  for (const text of fields.get('anniversary') ?? []) {
    const date = parseLooseDate(text);
    if (date) maker.add('anniversaries', 'd', { kind: 'wedding', date });
  }
  for (const note of fields.get('notes') ?? []) maker.add('notes', 'n', { note });
  const keywords = (fields.get('categories') ?? []).flatMap(categoriesFrom);
  if (keywords.length) maker.card.keywords = Object.fromEntries(keywords.map((word) => [word, true]));
}

/** One row as a card, or null when it has nothing to call the contact by. */
export function rowToCard(row: readonly string[], mapping: CsvMapping): CardDraft | null {
  const { card, slots } = collect(row, mapping);
  const maker = new CardMaker();
  addCardFields(maker, card);
  for (const slot of slots.values()) addSlot(maker, slot);
  const draft = maker.card as CardDraft;
  const name = !draft.name?.full && draft.name?.components?.length ? { ...draft.name, full: composedName(draft) } : draft.name;
  const result: CardDraft = { ...draft, ...(name ? { name } : {}), uid: newUid() };
  return cardName(result) ? result : null;
}

export interface CsvImport {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly mapping: CsvMapping;
}

/** Headers, data rows and the guessed mapping of a CSV file. */
export function readCsv(text: string): CsvImport {
  const [headers = [], ...rows] = parseCsv(text);
  return { headers, rows, mapping: guessMapping(headers) };
}

export function csvCards(data: CsvImport, mapping: CsvMapping = data.mapping): { cards: CardDraft[]; broken: number } {
  const cards: CardDraft[] = [];
  let broken = 0;
  for (const row of data.rows) {
    const card = rowToCard(row, mapping);
    if (card) cards.push(card);
    else broken += 1;
  }
  return { cards, broken };
}

// ── Cards to CSV (Google's columns) ────────────────────────────────────────

function kindLabel(entry: { readonly contexts?: Flags; readonly features?: Flags; readonly pref?: number; readonly label?: string }): string {
  const words: string[] = [];
  if (entry.pref === 1) words.push('*');
  if (entry.contexts?.work) words.push('Work');
  if (entry.contexts?.private) words.push('Home');
  if (entry.features?.mobile) words.push('Mobile');
  if (entry.features?.fax) words.push('Fax');
  if (entry.features?.pager) words.push('Pager');
  if (entry.label) words.push(entry.label);
  return words.join(' ');
}

function isoDate(date: PartialDate | undefined): string {
  if (!date?.month || !date.day) return '';
  const month = String(date.month).padStart(2, '0');
  const day = String(date.day).padStart(2, '0');
  return date.year ? `${String(date.year).padStart(4, '0')}-${month}-${day}` : `--${month}-${day}`;
}

function nameParts(card: CardFields, kind: string): string {
  return (card.name?.components ?? [])
    .filter((part) => part.kind === kind)
    .map((part) => part.value)
    .join(' ');
}

function birthday(card: CardFields): string {
  const found = values(card.anniversaries).find((item) => item.kind === 'birth' && !('utc' in item.date));
  return isoDate(found?.date as PartialDate | undefined);
}

function addressCells(card: CardFields, index: number): string[] {
  const entry = ranked(card.addresses)[index]?.[1];
  if (!entry) return ['', '', '', '', '', '', '', '', ''];
  const part = (kind: string) =>
    (entry.components ?? [])
      .filter((item) => item.kind === kind)
      .map((item) => item.value)
      .join(' ');
  const street = ['number', 'name'].map(part).filter(Boolean).join(' ');
  return [kindLabel(entry), entry.full ?? '', street, part('locality'), part('postOfficeBox'), part('region'), part('postcode'), part('country') || (entry.countryCode ?? ''), part('apartment')];
}

interface Counts {
  readonly emails: number;
  readonly phones: number;
  readonly addresses: number;
  readonly links: number;
}

function headerRow(counts: Counts): string[] {
  const headers = ['Name', 'First Name', 'Middle Name', 'Last Name', 'Name Prefix', 'Name Suffix', 'Nickname', 'Organization Name', 'Organization Title', 'Organization Department', 'Birthday', 'Notes', 'Labels'];
  for (let index = 1; index <= counts.emails; index++) headers.push(`E-mail ${index} - Label`, `E-mail ${index} - Value`);
  for (let index = 1; index <= counts.phones; index++) headers.push(`Phone ${index} - Label`, `Phone ${index} - Value`);
  const parts = ['Label', 'Formatted', 'Street', 'City', 'PO Box', 'Region', 'Postal Code', 'Country', 'Extended Address'];
  for (let index = 1; index <= counts.addresses; index++) headers.push(...parts.map((part) => `Address ${index} - ${part}`));
  for (let index = 1; index <= counts.links; index++) headers.push(`Website ${index} - Label`, `Website ${index} - Value`);
  return headers;
}

function pairs<T extends { readonly pref?: number }>(map: Readonly<Record<string, T>> | undefined, count: number, value: (entry: T) => string): string[] {
  const list = ranked(map);
  const cells: string[] = [];
  for (let index = 0; index < count; index++) {
    const entry = list[index]?.[1];
    cells.push(entry ? kindLabel(entry) : '', entry ? value(entry) : '');
  }
  return cells;
}

function csvRow(card: CardFields, counts: Counts): string[] {
  const org = values(card.organizations)[0];
  const row = [
    cardName(card),
    nameParts(card, 'given'),
    nameParts(card, 'given2'),
    nameParts(card, 'surname'),
    nameParts(card, 'title'),
    [nameParts(card, 'generation'), nameParts(card, 'credential')].filter(Boolean).join(' '),
    values(card.nicknames)
      .map((nick) => nick.name)
      .join(' ::: '),
    org?.name ?? '',
    values(card.titles)[0]?.name ?? '',
    (org?.units ?? []).map((unit) => unit.name).join(' '),
    birthday(card),
    values(card.notes)
      .map((note) => note.note)
      .join('\n\n'),
    keywordsOf(card).join(' ::: '),
  ];
  row.push(...pairs(card.emails, counts.emails, (email) => email.address));
  row.push(...pairs(card.phones, counts.phones, (phone) => phone.number));
  for (let index = 0; index < counts.addresses; index++) row.push(...addressCells(card, index));
  row.push(...pairs(card.links, counts.links, (link) => link.uri));
  return row;
}

/** Many cards as a Google-style CSV file. */
export function cardsToCsv(cards: readonly CardFields[]): string {
  const most = (pick: (card: CardFields) => number) => Math.max(1, ...cards.map(pick));
  const counts: Counts = {
    emails: most((card) => Object.keys(card.emails ?? {}).length),
    phones: most((card) => Object.keys(card.phones ?? {}).length),
    addresses: most((card) => Object.keys(card.addresses ?? {}).length),
    links: most((card) => Object.keys(card.links ?? {}).length),
  };
  return toCsv([headerRow(counts), ...cards.map((card) => csvRow(card, counts))]);
}
