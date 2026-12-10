// JSContact (RFC 9553) as Stalwart stores it, and the small helpers every part
// of Contacts uses: names, sort keys, preferred entries. A card keeps every
// property it came with; the editor only replaces what it shows.
import type { EntityRef, PersonRef } from '@contracts/wire.generated';

export type Flags = Readonly<Record<string, boolean>>;

export interface NameComponent {
  readonly kind: string;
  readonly value: string;
  readonly phonetic?: string;
}

export interface CardName {
  readonly full?: string;
  readonly components?: readonly NameComponent[];
  readonly isOrdered?: boolean;
  readonly defaultSeparator?: string;
  readonly sortAs?: Readonly<Record<string, string>>;
}

interface Pref {
  readonly contexts?: Flags;
  readonly pref?: number;
  readonly label?: string;
}

export interface EmailAddress extends Pref {
  readonly address: string;
}

export interface Phone extends Pref {
  readonly number: string;
  readonly features?: Flags;
}

export interface AddressComponent {
  readonly kind: string;
  readonly value: string;
}

export interface Address extends Pref {
  readonly components?: readonly AddressComponent[];
  readonly isOrdered?: boolean;
  readonly countryCode?: string;
  readonly coordinates?: string;
  readonly timeZone?: string;
  readonly full?: string;
  readonly defaultSeparator?: string;
}

export interface Organization {
  readonly name?: string;
  readonly units?: readonly { readonly name: string }[];
  readonly sortAs?: string;
  readonly contexts?: Flags;
}

export interface Title {
  readonly name: string;
  readonly kind?: string;
  readonly organizationId?: string;
}

export interface PartialDate {
  readonly '@type'?: 'PartialDate';
  readonly year?: number;
  readonly month?: number;
  readonly day?: number;
}

export interface Timestamp {
  readonly '@type': 'Timestamp';
  readonly utc: string;
}

export interface Anniversary {
  readonly kind?: string;
  readonly date: PartialDate | Timestamp;
  readonly place?: Address;
}

export interface OnlineService extends Pref {
  readonly service?: string;
  readonly uri?: string;
  readonly user?: string;
}

export interface Note {
  readonly note: string;
  readonly created?: string;
  readonly author?: { readonly name?: string; readonly uri?: string };
}

export interface Media extends Pref {
  readonly kind?: string;
  readonly uri?: string;
  readonly blobId?: string;
  readonly mediaType?: string;
}

export interface Link extends Pref {
  readonly uri: string;
  readonly kind?: string;
}

export interface Related {
  readonly relation?: Flags;
}

export interface LanguagePref extends Pref {
  readonly language: string;
}

export interface SpeakToAs {
  readonly grammaticalGender?: string;
  readonly pronouns?: Readonly<Record<string, { readonly pronouns: string; readonly contexts?: Flags; readonly pref?: number }>>;
}

export interface CalendarLink extends Pref {
  readonly kind?: string;
  readonly uri: string;
}

export interface CryptoKey extends Pref {
  readonly uri?: string;
  readonly kind?: string;
  readonly mediaType?: string;
}

export type CardKind = 'individual' | 'org' | 'group' | 'location' | 'device' | 'application';

/** The fields Contacts reads. Anything else a card holds is kept untouched. */
export interface CardFields {
  readonly '@type'?: string;
  readonly version?: string;
  readonly uid?: string;
  /** A CardKind, or another kind a newer client wrote. */
  readonly kind?: string;
  readonly addressBookIds?: Flags;
  readonly name?: CardName;
  readonly nicknames?: Readonly<Record<string, { readonly name: string }>>;
  readonly organizations?: Readonly<Record<string, Organization>>;
  readonly titles?: Readonly<Record<string, Title>>;
  readonly emails?: Readonly<Record<string, EmailAddress>>;
  readonly phones?: Readonly<Record<string, Phone>>;
  readonly addresses?: Readonly<Record<string, Address>>;
  readonly onlineServices?: Readonly<Record<string, OnlineService>>;
  readonly anniversaries?: Readonly<Record<string, Anniversary>>;
  readonly notes?: Readonly<Record<string, Note>>;
  readonly keywords?: Flags;
  readonly media?: Readonly<Record<string, Media>>;
  readonly links?: Readonly<Record<string, Link>>;
  readonly relatedTo?: Readonly<Record<string, Related>>;
  readonly speakToAs?: SpeakToAs;
  readonly preferredLanguages?: Readonly<Record<string, LanguagePref>>;
  readonly cryptoKeys?: Readonly<Record<string, CryptoKey>>;
  readonly calendars?: Readonly<Record<string, CalendarLink>>;
  readonly schedulingAddresses?: Readonly<Record<string, { readonly uri: string }>>;
  readonly members?: Flags;
  readonly created?: string;
  readonly updated?: string;
}

/** A card as the engine stores it. */
export type Card = CardFields & { readonly id: string } & Readonly<Record<string, unknown>>;

/** A card not saved yet (import, new contact): no id. */
export type CardDraft = CardFields & Readonly<Record<string, unknown>>;

export const CARD_TYPE = 'ContactCard';
export const BOOK_TYPE = 'AddressBook';

function prefOf(value: object): number {
  return 'pref' in value && typeof value.pref === 'number' ? value.pref : 101;
}

/** Map entries with the preferred ones first (lower pref wins; none comes last), then by key. */
export function ranked<T extends object>(map: Readonly<Record<string, T>> | undefined): [string, T][] {
  if (!map) return [];
  return Object.entries(map).sort(([ka, a], [kb, b]) => prefOf(a) - prefOf(b) || ka.localeCompare(kb));
}

export function values<T>(map: Readonly<Record<string, T>> | undefined): T[] {
  return map ? Object.values(map) : [];
}

function component(card: CardFields, kind: string): string {
  return (card.name?.components ?? [])
    .filter((part) => part.kind === kind)
    .map((part) => part.value.trim())
    .filter(Boolean)
    .join(' ');
}

export function givenName(card: CardFields): string {
  return component(card, 'given');
}

export function surname(card: CardFields): string {
  return [component(card, 'surname'), component(card, 'surname2')].filter(Boolean).join(' ');
}

/** The name as components put it together, in their order ("Dr Ana María Alvarez Jr"). */
export function composedName(card: CardFields): string {
  const parts = card.name?.components ?? [];
  const words = parts.filter((part) => part.kind !== 'separator').map((part) => part.value.trim()).filter(Boolean);
  if (card.name?.isOrdered) return words.join(card.name.defaultSeparator ?? ' ');
  const order = ['title', 'given', 'given2', 'surname', 'surname2', 'generation', 'credential'];
  return order
    .map((kind) => component(card, kind))
    .filter(Boolean)
    .join(' ');
}

export function primaryOrg(card: CardFields): string {
  return ranked(card.organizations)
    .map(([, org]) => org.name?.trim() ?? '')
    .find(Boolean) ?? '';
}

export function primaryTitle(card: CardFields): string {
  return values(card.titles)
    .map((title) => title.name.trim())
    .find(Boolean) ?? '';
}

export function primaryEmail(card: CardFields): string {
  return ranked(card.emails)
    .map(([, email]) => email.address.trim())
    .find(Boolean) ?? '';
}

export function primaryPhone(card: CardFields): string {
  return ranked(card.phones)
    .map(([, phone]) => phone.number.trim())
    .find(Boolean) ?? '';
}

export function emailsOf(card: CardFields): string[] {
  return ranked(card.emails)
    .map(([, email]) => email.address.trim())
    .filter(Boolean);
}

export function phonesOf(card: CardFields): string[] {
  return ranked(card.phones)
    .map(([, phone]) => phone.number.trim())
    .filter(Boolean);
}

/** What to call the card: its full name, else its parts, else its company, address or number. Empty when nothing. */
export function cardName(card: CardFields): string {
  return card.name?.full?.trim() || composedName(card) || primaryOrg(card) || primaryEmail(card) || primaryPhone(card);
}

export function isGroup(card: CardFields): boolean {
  return card.kind === 'group';
}

export function isOrg(card: CardFields): boolean {
  return card.kind === 'org';
}

/** The photo to show, if any (preferred first). */
export function photoOf(card: CardFields): Media | null {
  return (
    ranked(card.media)
      .map(([, media]) => media)
      .find((media) => (media.kind ?? 'photo') === 'photo' && (media.blobId || media.uri)) ?? null
  );
}

export function keywordsOf(card: CardFields): string[] {
  return Object.entries(card.keywords ?? {})
    .filter(([, on]) => on)
    .map(([word]) => word);
}

export function inBook(card: CardFields, bookId: string): boolean {
  return card.addressBookIds?.[bookId] === true;
}

export function personRef(card: CardFields, avatarUrl?: string): PersonRef {
  const name = cardName(card);
  const email = primaryEmail(card);
  return {
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

export function cardRef(card: Card, account: string): EntityRef {
  return { kind: 'contacts.card', id: card.id, accountId: account, title: cardName(card), url: cardUrl(account, card.id) };
}

export function cardUrl(account: string, id: string): string {
  return `/contacts?account=${encodeURIComponent(account)}&card=${encodeURIComponent(id)}`;
}

/** A fresh uid for a new card (RFC 9562 version 4, as urn:uuid like other clients write). */
export function newUid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A short random key for a new map entry ("e3k9"). */
export function newKey(prefix: string, taken: Readonly<Record<string, unknown>> | undefined = {}): string {
  for (let index = 1; ; index++) {
    const key = `${prefix}${index}`;
    if (!Object.hasOwn(taken, key)) return key;
  }
}

/** The domain of an address, lower-cased ("client.example"). */
export function domainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return at < 0 ? '' : address.slice(at + 1).trim().toLowerCase();
}

/** Birthday as month and day (and year when known), or null. */
export function birthdayOf(card: CardFields): PartialDate | null {
  for (const anniversary of values(card.anniversaries)) {
    if ((anniversary.kind ?? '') !== 'birth') continue;
    const date = anniversary.date;
    if ('utc' in date) {
      const parsed = new Date(date.utc);
      if (!Number.isNaN(parsed.getTime())) return { year: parsed.getUTCFullYear(), month: parsed.getUTCMonth() + 1, day: parsed.getUTCDate() };
      continue;
    }
    if (date.month) return date;
  }
  return null;
}

/** Whole years from a date to `today` (an age, or years married), or null without a year. */
export function yearsSince(date: PartialDate, today: { year: number; month: number; day: number }): number | null {
  if (!date.year || !date.month || !date.day) return null;
  let years = today.year - date.year;
  if (today.month < date.month || (today.month === date.month && today.day < date.day)) years -= 1;
  return years >= 0 ? years : null;
}

/** The person's time zone, when an address says so. */
export function timeZoneOf(card: CardFields): string | null {
  return (
    ranked(card.addresses)
      .map(([, address]) => address.timeZone ?? '')
      .find(Boolean) ?? null
  );
}

/** Text a search matches against: names, addresses, numbers, companies, titles, notes, categories. */
export function searchText(card: CardFields): string {
  const parts: string[] = [cardName(card), composedName(card)];
  for (const nick of values(card.nicknames)) parts.push(nick.name);
  parts.push(...emailsOf(card), ...phonesOf(card).map((number) => number.replace(/[^\d+]/g, '')), ...phonesOf(card));
  for (const org of values(card.organizations)) parts.push(org.name ?? '', ...(org.units ?? []).map((unit) => unit.name));
  for (const title of values(card.titles)) parts.push(title.name);
  for (const note of values(card.notes)) parts.push(note.note);
  for (const address of values(card.addresses)) parts.push(...(address.components ?? []).map((part) => part.value), address.full ?? '');
  parts.push(...keywordsOf(card));
  return foldText(parts.join('\n'));
}

/** Lower case without accents, for matching ("José" matches "jose"). */
export function foldText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLocaleLowerCase();
}

/** RFC 6901 escaping for a key inside a JMAP patch path. */
export function pathKey(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}
