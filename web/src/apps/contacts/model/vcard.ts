// vCard 2.1, 3.0 and 4.0 (with Apple and Android habits) to JSContact, and
// JSContact back to vCard 4.0. Stalwart offers no ContactCard/parse here, so
// both directions run in the browser.
import { countryCodeFor, countryName } from './address';
import {
  cardName,
  composedName,
  keywordsOf,
  newUid,
  ranked,
  values,
  type Address,
  type AddressComponent,
  type Anniversary,
  type CalendarLink,
  type CardDraft,
  type CardFields,
  type Flags,
  type NameComponent,
  type OnlineService,
  type PartialDate,
} from './card';

// ── Reading ────────────────────────────────────────────────────────────────

interface ContentLine {
  /** Apple's item group ("item1"), lower case, or ''. */
  readonly group: string;
  readonly name: string;
  readonly params: ReadonlyMap<string, readonly string[]>;
  /** Unescaped text (quoted-printable and charsets applied); base64 stays base64. */
  readonly value: string;
  /** The value before unescaping, for structured splits. */
  readonly raw: string;
  readonly base64: boolean;
}

/** Text from a file's bytes: UTF-8 (or UTF-16 with a BOM), else Windows-1252 like old exports. */
export function decodeFile(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/u, '');
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function isQuotedPrintable(line: string): boolean {
  const colon = line.indexOf(':');
  return colon > 0 && line.slice(0, colon).toLowerCase().includes('quoted-printable');
}

/** Logical lines: RFC folding undone, and 2.1 quoted-printable soft breaks joined. */
export function unfold(text: string): string[] {
  const out: string[] = [];
  let softBreak = false;
  for (const raw of text.split(/\r\n|\n|\r/u)) {
    const last = out.length - 1;
    if (last >= 0 && softBreak) {
      const joined = (out[last] ?? '').slice(0, -1) + raw.trimStart();
      out[last] = joined;
      softBreak = joined.endsWith('=');
    } else if (last >= 0 && (raw.startsWith(' ') || raw.startsWith('\t'))) {
      out[last] = (out[last] ?? '') + raw.slice(1);
    } else {
      out.push(raw);
      softBreak = raw.endsWith('=') && isQuotedPrintable(raw);
    }
  }
  return out.filter((line) => line.trim() !== '');
}

function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let current = '';
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (char === separator && !quoted) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  parts.push(current);
  return parts;
}

const ENCODINGS = new Set(['quoted-printable', 'base64', 'b', '8bit', '7bit']);

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

function parseParams(parts: readonly string[]): Map<string, string[]> {
  const params = new Map<string, string[]>();
  const add = (key: string, value: string) => params.set(key, [...(params.get(key) ?? []), value]);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq >= 0) {
      const key = part.slice(0, eq).trim().toUpperCase();
      for (const value of splitOutsideQuotes(part.slice(eq + 1), ',')) add(key, unquote(value));
      continue;
    }
    // vCard 2.1 bare values: TEL;WORK;VOICE or PHOTO;JPEG;ENCODING=BASE64
    const bare = part.trim().toLowerCase();
    if (bare) add(ENCODINGS.has(bare) ? 'ENCODING' : 'TYPE', bare);
  }
  return params;
}

function decodeQuotedPrintable(text: string, charset: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 0; index < text.length; index++) {
    const hex = text.slice(index + 1, index + 3);
    if (text[index] === '=' && /^[0-9A-Fa-f]{2}$/u.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else bytes.push(...encoder.encode(text[index] ?? ''));
  }
  try {
    return new TextDecoder(charset || 'utf-8').decode(new Uint8Array(bytes));
  } catch {
    return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
  }
}

function colonIndex(line: string): number {
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === ':' && !quoted) return index;
  }
  return -1;
}

function unescapeText(text: string): string {
  return text.replace(/\\([\\;,nN:])/gu, (_whole, char: string) => (char === 'n' || char === 'N' ? '\n' : char)).replace(/\r\n?/gu, '\n');
}

function parseLine(line: string): ContentLine | null {
  const colon = colonIndex(line);
  if (colon < 0) return null;
  const [head = '', ...paramParts] = splitOutsideQuotes(line.slice(0, colon), ';');
  const dot = head.lastIndexOf('.');
  const params = parseParams(paramParts);
  const encoding = (params.get('ENCODING')?.[0] ?? '').toLowerCase();
  const raw = encoding === 'quoted-printable' ? decodeQuotedPrintable(line.slice(colon + 1), params.get('CHARSET')?.[0] ?? '') : line.slice(colon + 1);
  const base64 = encoding === 'b' || encoding === 'base64';
  return {
    group: dot > 0 ? head.slice(0, dot).toLowerCase() : '',
    name: (dot > 0 ? head.slice(dot + 1) : head).trim().toUpperCase(),
    params,
    raw,
    value: base64 ? raw.replace(/\s+/gu, '') : unescapeText(raw),
    base64,
  };
}

/** Split a structured value on unescaped separators, then unescape each part. */
function splitValue(raw: string, separator: ';' | ','): string[] {
  const parts: string[] = [];
  let current = '';
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index] ?? '';
    if (char === '\\' && index + 1 < raw.length) {
      current += char + (raw[index + 1] ?? '');
      index += 1;
    } else if (char === separator) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  parts.push(current);
  return parts.map(unescapeText);
}

function typesOf(line: ContentLine): Set<string> {
  const types = new Set<string>();
  for (const value of line.params.get('TYPE') ?? []) {
    for (const type of value.toLowerCase().split(',')) if (type.trim()) types.add(type.trim());
  }
  return types;
}

function prefOf(line: ContentLine, types: ReadonlySet<string>): number | undefined {
  const pref = Number(line.params.get('PREF')?.[0]);
  if (Number.isInteger(pref) && pref >= 1 && pref <= 100) return pref;
  return types.has('pref') ? 1 : undefined;
}

function contextsOf(types: ReadonlySet<string>): Flags | undefined {
  const contexts: Record<string, boolean> = {};
  if (types.has('work')) contexts.work = true;
  if (types.has('home')) contexts.private = true;
  return Object.keys(contexts).length ? contexts : undefined;
}

/** Drop empty values, so cards carry no `undefined`, '' or {}. */
export function compact<T extends Readonly<Record<string, unknown>>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null || item === '') continue;
    if (typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 0) continue;
    out[key] = item;
  }
  return out as T;
}

const PHONE_FEATURES: Readonly<Record<string, string>> = {
  cell: 'mobile',
  mobile: 'mobile',
  iphone: 'mobile',
  voice: 'voice',
  fax: 'fax',
  pager: 'pager',
  text: 'text',
  video: 'video',
  textphone: 'textphone',
};

/** Apple's X-ABLabel values like "_$!<Mobile>!$_" become "Mobile". */
function cleanLabel(label: string): string {
  const value = label.trim();
  if (value.startsWith('_$!<') && value.endsWith('>!$_')) return value.slice(4, -4).trim();
  return value;
}

function datePart(year: number, month: number, day: number, noYear: boolean): PartialDate | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return noYear ? { '@type': 'PartialDate', month, day } : { '@type': 'PartialDate', year, month, day };
}

/** A vCard date (19900517, 1990-05-17, --0517, --05-17, 1990-05-17T…) as a partial date. */
export function parseVcardDate(text: string, omitYear?: string): PartialDate | null {
  const value = text.trim();
  let match = /^--(\d{2})-?(\d{2})$/u.exec(value);
  if (match) return datePart(0, Number(match[1]), Number(match[2]), true);
  match = /^(\d{4})-?(\d{2})-?(\d{2})(?:T[\d:Z+-]*)?$/u.exec(value);
  if (match) {
    const year = Number(match[1]);
    // Apple writes 1604 for "no year"; Android sometimes 0000.
    const noYear = year === 0 || year === 1604 || (omitYear !== undefined && Number(omitYear) === year);
    return datePart(year, Number(match[2]), Number(match[3]), noYear);
  }
  match = /^(\d{4})-(\d{2})$/u.exec(value);
  if (match) return { '@type': 'PartialDate', year: Number(match[1]), month: Number(match[2]) };
  return null;
}

const N_KINDS = ['surname', 'given', 'given2', 'title', 'credential', 'surname2', 'generation'] as const;
/** Order a name shows in when the card says nothing else. */
const SHOW_ORDER = ['title', 'given', 'given2', 'surname', 'surname2', 'generation', 'credential'] as const;

function nameComponents(raw: string): NameComponent[] {
  const found: NameComponent[] = [];
  splitValue(raw, ';').forEach((part, index) => {
    const kind = N_KINDS[index];
    if (!kind) return;
    for (const value of splitValue(part, ',')) if (value.trim()) found.push({ kind, value: value.trim() });
  });
  return SHOW_ORDER.flatMap((kind) => found.filter((part) => part.kind === kind));
}

const ADR_KINDS = ['postOfficeBox', 'apartment', 'name', 'locality', 'region', 'postcode', 'country'] as const;

interface Builder {
  readonly card: Record<string, unknown>;
  readonly counters: Map<string, number>;
  /** Group name to its X-ABLabel (Apple's per-item labels). */
  readonly labels: Map<string, string>;
  hasFn: boolean;
  skippedPhoto: boolean;
}

interface LineInfo {
  readonly types: ReadonlySet<string>;
  readonly pref: number | undefined;
  readonly label: string | undefined;
  /** contexts, pref and label, for entries that take them. */
  readonly common: Readonly<Record<string, unknown>>;
}

type Handler = (builder: Builder, line: ContentLine, info: LineInfo) => void;

function put(builder: Builder, map: string, prefix: string, value: Readonly<Record<string, unknown>>): void {
  const next = (builder.counters.get(map) ?? 0) + 1;
  builder.counters.set(map, next);
  builder.card[map] = { ...(builder.card[map] as Record<string, unknown> | undefined), [`${prefix}${next}`]: compact(value) };
}

function field<T>(builder: Builder, name: string): T | undefined {
  return builder.card[name] as T | undefined;
}

/** Photos bigger than this (about 1 MB of image) are left out of an import. */
const MAX_PHOTO_CHARS = 1_400_000;
const IMAGE_TYPES = new Set(['jpeg', 'jpg', 'png', 'gif', 'webp', 'bmp', 'heic']);

function photoFrom(line: ContentLine, types: ReadonlySet<string>): { uri: string; mediaType?: string } | null {
  const value = line.value.trim();
  if (!value) return null;
  if (line.base64) {
    const type = [...types].find((item) => IMAGE_TYPES.has(item)) ?? 'jpeg';
    const mediaType = `image/${type === 'jpg' ? 'jpeg' : type}`;
    return { uri: `data:${mediaType};base64,${value}`, mediaType };
  }
  if (value.toLowerCase().startsWith('data:')) {
    const mediaType = /^data:([^;,]+)/iu.exec(value)?.[1];
    return compact({ uri: value.replace(/\s+/gu, ''), mediaType });
  }
  return /^https?:\/\//iu.test(value) ? { uri: value } : null;
}

const SERVICE_PROPS: Readonly<Record<string, string>> = {
  'X-SKYPE': 'Skype',
  'X-SKYPE-USERNAME': 'Skype',
  'X-AIM': 'AIM',
  'X-ICQ': 'ICQ',
  'X-JABBER': 'Jabber',
  'X-MSN': 'MSN',
  'X-YAHOO': 'Yahoo',
  'X-GTALK': 'Google Talk',
  'X-GOOGLE-TALK': 'Google Talk',
  'X-TWITTER': 'Twitter',
  'X-QQ': 'QQ',
};

const SCHEME_SERVICE: Readonly<Record<string, string>> = {
  xmpp: 'XMPP',
  sip: 'SIP',
  skype: 'Skype',
  aim: 'AIM',
  ymsgr: 'Yahoo',
  msnim: 'MSN',
  irc: 'IRC',
  icq: 'ICQ',
};

const readFn: Handler = (builder, line) => {
  if (!line.value.trim()) return;
  builder.card.name = { ...field<object>(builder, 'name'), full: line.value.trim() };
  builder.hasFn = true;
};

const readN: Handler = (builder, line) => {
  const components = nameComponents(line.raw);
  if (components.length) builder.card.name = { ...field<object>(builder, 'name'), components, isOrdered: true };
};

const readNickname: Handler = (builder, line) => {
  for (const nick of splitValue(line.raw, ',')) if (nick.trim()) put(builder, 'nicknames', 'k', { name: nick.trim() });
};

const readEmail: Handler = (builder, line, info) => {
  if (line.value.trim()) put(builder, 'emails', 'e', { address: line.value.trim(), ...info.common });
};

const readTel: Handler = (builder, line, info) => {
  const number = line.value.trim().replace(/^tel:/iu, '');
  if (!number) return;
  const features: Record<string, boolean> = {};
  for (const type of info.types) {
    const feature = PHONE_FEATURES[type];
    if (feature) features[feature] = true;
  }
  const label = info.label ?? (info.types.has('main') ? 'main' : undefined);
  put(builder, 'phones', 'p', { number, features, ...info.common, label });
};

const readAdr: Handler = (builder, line, info) => {
  const parts = splitValue(line.raw, ';').map((part) => part.trim());
  const components: AddressComponent[] = [];
  parts.forEach((value, index) => {
    const kind = ADR_KINDS[index];
    if (kind && value) components.push({ kind, value });
  });
  const full = line.params.get('LABEL')?.[0];
  if (!components.length && !full) return;
  const code = countryCodeFor(parts[6] ?? '');
  put(builder, 'addresses', 'a', { components, full: full ? unescapeText(full) : undefined, countryCode: code || undefined, ...info.common });
};

const readOrg: Handler = (builder, line) => {
  const [name = '', ...units] = splitValue(line.raw, ';').map((part) => part.trim());
  const kept = units.filter(Boolean);
  if (name || kept.length) put(builder, 'organizations', 'o', { name, units: kept.length ? kept.map((unit) => ({ name: unit })) : undefined });
};

const readTitle: Handler = (builder, line) => {
  if (line.value.trim()) put(builder, 'titles', 't', { name: line.value.trim(), kind: line.name === 'ROLE' ? 'role' : 'title' });
};

function anniversaryKind(line: ContentLine, label: string | undefined): string {
  if (line.name === 'BDAY') return 'birth';
  if (line.name === 'DEATHDATE') return 'death';
  if (line.name !== 'X-ABDATE' || /anniversary/iu.test(label ?? '')) return 'wedding';
  return 'other';
}

const readDate: Handler = (builder, line, info) => {
  const date = parseVcardDate(line.value, line.params.get('X-APPLE-OMIT-YEAR')?.[0]);
  if (!date) return;
  const kind = anniversaryKind(line, info.label);
  put(builder, 'anniversaries', 'd', { kind, date, label: kind === 'other' ? info.label : undefined });
};

const readNote: Handler = (builder, line) => {
  if (line.value.trim()) put(builder, 'notes', 'n', { note: line.value.trim() });
};

const readUrl: Handler = (builder, line, info) => {
  if (line.value.trim()) put(builder, 'links', 'l', { uri: line.value.trim(), ...info.common });
};

const readCategories: Handler = (builder, line) => {
  const keywords: Record<string, boolean> = { ...field<Flags>(builder, 'keywords') };
  for (const word of splitValue(line.raw, ',')) if (word.trim()) keywords[word.trim()] = true;
  builder.card.keywords = keywords;
};

const readPhoto: Handler = (builder, line, info) => {
  const photo = photoFrom(line, info.types);
  if (!photo) return;
  if (photo.uri.length > MAX_PHOTO_CHARS) {
    builder.skippedPhoto = true;
    return;
  }
  put(builder, 'media', 'm', { kind: line.name === 'LOGO' ? 'logo' : 'photo', ...photo });
};

const readImpp: Handler = (builder, line, info) => {
  const uri = line.value.trim();
  if (!uri) return;
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(uri)?.[1]?.toLowerCase() ?? '';
  put(builder, 'onlineServices', 's', { uri, service: SCHEME_SERVICE[scheme], ...info.common });
};

const readSocial: Handler = (builder, line, info) => {
  const service = [...info.types].find((type) => type !== 'pref') ?? '';
  const user = line.params.get('X-USER')?.[0] ?? '';
  const uri = line.value.trim();
  if (!uri && !user) return;
  put(builder, 'onlineServices', 's', { service: service ? service.charAt(0).toUpperCase() + service.slice(1) : undefined, uri, user });
};

const readLang: Handler = (builder, line, info) => {
  if (line.value.trim()) put(builder, 'preferredLanguages', 'l', { language: line.value.trim(), pref: info.pref });
};

const KINDS = new Set(['individual', 'org', 'group', 'location']);

const readKind: Handler = (builder, line) => {
  const kind = line.value.trim().toLowerCase();
  if (KINDS.has(kind)) builder.card.kind = kind;
};

const readMember: Handler = (builder, line) => {
  const member = line.value.trim();
  if (member) builder.card.members = { ...field<Flags>(builder, 'members'), [member]: true };
};

const readUid: Handler = (builder, line) => {
  if (line.value.trim()) builder.card.uid = line.value.trim();
};

const readPronouns: Handler = (builder, line) => {
  if (!line.value.trim()) return;
  const speak = field<Record<string, unknown>>(builder, 'speakToAs') ?? {};
  const pronouns = (speak.pronouns as Record<string, unknown> | undefined) ?? {};
  builder.card.speakToAs = { ...speak, pronouns: { ...pronouns, [`p${Object.keys(pronouns).length + 1}`]: { pronouns: line.value.trim() } } };
};

const readGender: Handler = (builder, line) => {
  if (line.value.trim()) builder.card.speakToAs = { ...field<object>(builder, 'speakToAs'), grammaticalGender: line.value.trim().toLowerCase() };
};

function addRelated(builder: Builder, who: string, relation: Flags): void {
  builder.card.relatedTo = { ...field<object>(builder, 'relatedTo'), [who]: Object.keys(relation).length ? { relation } : {} };
}

const readRelated: Handler = (builder, line, info) => {
  const who = line.value.trim();
  if (who) addRelated(builder, who, Object.fromEntries([...info.types].map((type) => [type, true])));
};

const readAppleRelated: Handler = (builder, line, info) => {
  const who = line.value.trim();
  if (who) addRelated(builder, who, info.label ? { [info.label.toLowerCase()]: true } : {});
};

const readKey: Handler = (builder, line) => {
  const value = line.value.trim();
  if (value) put(builder, 'cryptoKeys', 'k', { uri: line.base64 ? `data:application/pgp-keys;base64,${value}` : value });
};

const readCalendar: Handler = (builder, line) => {
  if (line.value.trim()) put(builder, 'calendars', 'c', { kind: line.name === 'FBURL' ? 'freeBusy' : 'calendar', uri: line.value.trim() });
};

const readCalAddress: Handler = (builder, line) => {
  if (line.value.trim()) put(builder, 'schedulingAddresses', 's', { uri: line.value.trim() });
};

const readTimeZone: Handler = (builder, line) => {
  const zone = line.value.trim();
  if (!/^[A-Za-z_]+\/[A-Za-z_/+-]+$/u.test(zone)) return;
  const addresses = field<Record<string, Address>>(builder, 'addresses') ?? {};
  const first = Object.keys(addresses)[0];
  if (first) builder.card.addresses = { ...addresses, [first]: { ...addresses[first], timeZone: zone } };
  else put(builder, 'addresses', 'a', { timeZone: zone });
};

const readPhonetic: Handler = (builder, line) => {
  const name = field<{ components?: NameComponent[] }>(builder, 'name');
  const kind = line.name === 'X-PHONETIC-FIRST-NAME' ? 'given' : 'surname';
  const phonetic = line.value.trim();
  if (!name?.components || !phonetic) return;
  builder.card.name = { ...name, components: name.components.map((part) => (part.kind === kind ? { ...part, phonetic } : part)) };
};

const readShowAs: Handler = (builder, line) => {
  if (line.value.trim().toUpperCase() === 'COMPANY') builder.card.kind = 'org';
};

const readService: Handler = (builder, line) => {
  const service = SERVICE_PROPS[line.name];
  if (service && line.value.trim()) put(builder, 'onlineServices', 's', { service, user: line.value.trim() });
};

const HANDLERS: Readonly<Record<string, Handler>> = {
  FN: readFn,
  N: readN,
  NICKNAME: readNickname,
  EMAIL: readEmail,
  TEL: readTel,
  ADR: readAdr,
  ORG: readOrg,
  TITLE: readTitle,
  ROLE: readTitle,
  BDAY: readDate,
  ANNIVERSARY: readDate,
  DEATHDATE: readDate,
  'X-ANNIVERSARY': readDate,
  'X-MS-ANNIVERSARY': readDate,
  'X-ABDATE': readDate,
  NOTE: readNote,
  URL: readUrl,
  CATEGORIES: readCategories,
  PHOTO: readPhoto,
  LOGO: readPhoto,
  IMPP: readImpp,
  'X-SOCIALPROFILE': readSocial,
  LANG: readLang,
  KIND: readKind,
  'X-ADDRESSBOOKSERVER-KIND': readKind,
  MEMBER: readMember,
  'X-ADDRESSBOOKSERVER-MEMBER': readMember,
  UID: readUid,
  PRONOUNS: readPronouns,
  GRAMGENDER: readGender,
  RELATED: readRelated,
  'X-ABRELATEDNAMES': readAppleRelated,
  KEY: readKey,
  CALURI: readCalendar,
  FBURL: readCalendar,
  CALADRURI: readCalAddress,
  TZ: readTimeZone,
  'X-PHONETIC-FIRST-NAME': readPhonetic,
  'X-PHONETIC-LAST-NAME': readPhonetic,
  'X-ABSHOWAS': readShowAs,
  ...Object.fromEntries(Object.keys(SERVICE_PROPS).map((name) => [name, readService])),
};

function lineInfo(builder: Builder, line: ContentLine): LineInfo {
  const types = typesOf(line);
  const pref = prefOf(line, types);
  const label = builder.labels.get(line.group);
  return { types, pref, label, common: compact({ contexts: contextsOf(types), pref, label }) };
}

function buildCard(lines: readonly ContentLine[]): { card: CardDraft; skippedPhoto: boolean } | null {
  const builder: Builder = { card: { '@type': 'Card', version: '1.0' }, counters: new Map(), labels: new Map(), hasFn: false, skippedPhoto: false };
  for (const line of lines) if (line.name === 'X-ABLABEL' && line.group) builder.labels.set(line.group, cleanLabel(line.value));
  // Names first, so phonetic names find their parts.
  const ordered = [...lines].sort((a, b) => Number(b.name === 'N') - Number(a.name === 'N'));
  for (const line of ordered) HANDLERS[line.name]?.(builder, line, lineInfo(builder, line));
  const draft = builder.card as CardDraft;
  const name = !builder.hasFn && draft.name?.components?.length ? { ...draft.name, full: composedName(draft) } : draft.name;
  const card: CardDraft = { ...draft, ...(name ? { name } : {}), uid: draft.uid ?? newUid() };
  return cardName(card) ? { card, skippedPhoto: builder.skippedPhoto } : null;
}

export interface ParsedCards {
  readonly cards: CardDraft[];
  /** Cards whose photo was too big to bring in. */
  readonly skippedPhotos: number;
  /** vCards with nothing to call them by (no name, company, address or number). */
  readonly broken: number;
}

function isMarker(line: ContentLine, name: 'BEGIN' | 'END'): boolean {
  return line.name === name && line.value.trim().toUpperCase() === 'VCARD';
}

/** Every vCard in a file, as JSContact cards (no ids yet). */
export function parseVcards(text: string): ParsedCards {
  const cards: CardDraft[] = [];
  let skippedPhotos = 0;
  let broken = 0;
  let lines: ContentLine[] | null = null;
  for (const raw of unfold(text)) {
    const line = parseLine(raw);
    if (!line) continue;
    if (isMarker(line, 'BEGIN')) lines = [];
    else if (isMarker(line, 'END') && lines) {
      const built = buildCard(lines);
      if (built) cards.push(built.card);
      else broken += 1;
      if (built?.skippedPhoto) skippedPhotos += 1;
      lines = null;
    } else lines?.push(line);
  }
  return { cards, skippedPhotos, broken };
}

// ── Writing ────────────────────────────────────────────────────────────────

function escapeText(text: string): string {
  return text.replace(/\\/gu, '\\\\').replace(/\r\n|\n|\r/gu, '\\n').replace(/,/gu, '\\,').replace(/;/gu, '\\;');
}

function quoteParam(value: string): string {
  return /[;:,"]/u.test(value) ? `"${value.replaceAll('"', "'")}"` : value;
}

/** Fold at 75 octets without splitting a character (RFC 6350 §3.2). */
export function foldLine(line: string): string {
  const encoder = new TextEncoder();
  const out: string[] = [];
  let current = '';
  let size = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    if (size + bytes > (out.length ? 74 : 75)) {
      out.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += bytes;
  }
  out.push(current);
  return out.join('\r\n ');
}

function param(name: string, value: string | number | undefined): string {
  return value === undefined || value === '' ? '' : `;${name}=${value}`;
}

function paramsFor(entry: { readonly contexts?: Flags; readonly pref?: number }, extraTypes: readonly string[] = []): string {
  const types = [...(entry.contexts?.work ? ['work'] : []), ...(entry.contexts?.private ? ['home'] : []), ...extraTypes];
  return param('TYPE', types.join(',')) + param('PREF', entry.pref);
}

function pad(value: number, size = 2): string {
  return String(value).padStart(size, '0');
}

function formatDate(date: PartialDate): string {
  if (date.year && date.month && date.day) return `${pad(date.year, 4)}${pad(date.month)}${pad(date.day)}`;
  if (date.month && date.day) return `--${pad(date.month)}${pad(date.day)}`;
  if (date.year && date.month) return `${pad(date.year, 4)}-${pad(date.month)}`;
  return date.year ? pad(date.year, 4) : '';
}

const ADR_SLOTS: Readonly<Record<string, number>> = {
  postOfficeBox: 0,
  apartment: 1,
  room: 1,
  floor: 1,
  building: 1,
  number: 2,
  name: 2,
  block: 2,
  district: 2,
  locality: 3,
  region: 4,
  postcode: 5,
  country: 6,
};

function adrValue(address: Address): string {
  const slots: string[][] = [[], [], [], [], [], [], []];
  for (const part of address.components ?? []) {
    const slot = ADR_SLOTS[part.kind];
    if (slot !== undefined && part.value.trim()) slots[slot]?.push(part.value.trim());
  }
  if (!slots[6]?.length && address.countryCode) slots[6]?.push(countryName(address.countryCode, 'en'));
  return slots.map((parts, index) => escapeText(parts.join(index === 2 ? ' ' : ', '))).join(';');
}

function nValue(card: CardFields): string {
  const pick = (kind: string) =>
    (card.name?.components ?? [])
      .filter((part) => part.kind === kind)
      .map((part) => escapeText(part.value))
      .join(',');
  const suffix = [pick('credential'), pick('generation')].filter(Boolean).join(',');
  return [pick('surname'), pick('given'), pick('given2'), pick('title'), suffix].join(';');
}

/** Photos to put inline: blob id to a data: URI, when the caller fetched them. */
export type PhotoData = ReadonlyMap<string, string>;

function identityLines(card: CardFields): string[] {
  const lines: string[] = [];
  if (card.uid) lines.push(`UID:${card.uid}`);
  if (card.kind && card.kind !== 'individual') lines.push(`KIND:${card.kind}`);
  lines.push(`FN:${escapeText(cardName(card))}`);
  if (card.name?.components?.length) lines.push(`N:${nValue(card)}`);
  const nicknames = values(card.nicknames)
    .map((nick) => escapeText(nick.name))
    .filter(Boolean);
  if (nicknames.length) lines.push(`NICKNAME:${nicknames.join(',')}`);
  for (const pronoun of values(card.speakToAs?.pronouns)) if (pronoun.pronouns) lines.push(`PRONOUNS:${escapeText(pronoun.pronouns)}`);
  if (card.speakToAs?.grammaticalGender) lines.push(`GRAMGENDER:${card.speakToAs.grammaticalGender.toUpperCase()}`);
  return lines;
}

function phoneTypes(features: Flags | undefined): string[] {
  return Object.keys(features ?? {})
    .filter((key) => features?.[key])
    .map((key) => (key === 'mobile' ? 'cell' : key));
}

function addressLine(address: Address): string | null {
  const value = adrValue(address);
  if (!value.replaceAll(';', '') && !address.full) return null;
  const label = address.full ? param('LABEL', quoteParam(address.full.replace(/\r?\n/gu, '\\n'))) : '';
  return `ADR${paramsFor(address)}${label}:${value}`;
}

function serviceLine(service: OnlineService): string | null {
  if (service.uri) return `IMPP${paramsFor(service)}:${service.uri}`;
  if (!service.user) return null;
  return `X-SOCIALPROFILE${param('TYPE', quoteParam((service.service ?? 'other').toLowerCase()))}:${escapeText(service.user)}`;
}

function present(lines: readonly (string | null)[]): string[] {
  return lines.filter((line): line is string => line !== null);
}

function contactLines(card: CardFields): string[] {
  return present([
    ...ranked(card.emails).map(([, email]) => (email.address ? `EMAIL${paramsFor(email)}:${email.address}` : null)),
    ...ranked(card.phones).map(([, phone]) => (phone.number ? `TEL${paramsFor(phone, phoneTypes(phone.features))}:${escapeText(phone.number)}` : null)),
    ...ranked(card.addresses).map(([, address]) => addressLine(address)),
    ...ranked(card.onlineServices).map(([, service]) => serviceLine(service)),
    ...ranked(card.links).map(([, link]) => (link.uri ? `URL${paramsFor(link)}:${link.uri}` : null)),
  ]);
}

function anniversaryLine(anniversary: Anniversary): string | null {
  const date = anniversary.date;
  const text = 'utc' in date ? date.utc.slice(0, 10).replaceAll('-', '') : formatDate(date);
  if (!text) return null;
  if (anniversary.kind === 'birth') return `BDAY:${text}`;
  if (anniversary.kind === 'death') return `DEATHDATE:${text}`;
  if (anniversary.kind === 'wedding') return `ANNIVERSARY:${text}`;
  return null;
}

function workLines(card: CardFields): string[] {
  const lines: string[] = [];
  for (const org of values(card.organizations)) {
    const units = (org.units ?? []).map((unit) => escapeText(unit.name));
    lines.push(`ORG:${[escapeText(org.name ?? ''), ...units].join(';')}`);
  }
  for (const title of values(card.titles)) if (title.name) lines.push(`${title.kind === 'role' ? 'ROLE' : 'TITLE'}:${escapeText(title.name)}`);
  return lines;
}

function relatedLine(who: string, relation: Flags | undefined): string {
  const types = Object.keys(relation ?? {}).filter((key) => relation?.[key]);
  return `RELATED${param('TYPE', types.join(','))};VALUE=text:${escapeText(who)}`;
}

function calendarLine(calendar: CalendarLink): string | null {
  if (!calendar.uri) return null;
  return `${calendar.kind === 'freeBusy' ? 'FBURL' : 'CALURI'}:${calendar.uri}`;
}

function extraLines(card: CardFields): string[] {
  const keywords = keywordsOf(card).map(escapeText);
  return present([
    ...values(card.anniversaries).map(anniversaryLine),
    ...values(card.notes).map((note) => (note.note ? `NOTE:${escapeText(note.note)}` : null)),
    keywords.length ? `CATEGORIES:${keywords.join(',')}` : null,
    ...ranked(card.preferredLanguages).map(([, language]) => (language.language ? `LANG${param('PREF', language.pref)}:${language.language}` : null)),
    ...Object.entries(card.relatedTo ?? {}).map(([who, related]) => relatedLine(who, related.relation)),
    ...Object.keys(card.members ?? {}).map((member) => (card.members?.[member] ? `MEMBER:${member}` : null)),
    ...values(card.calendars).map(calendarLine),
    ...values(card.schedulingAddresses).map((address) => (address.uri ? `CALADRURI:${address.uri}` : null)),
    ...values(card.cryptoKeys).map((key) => (key.uri ? `KEY:${key.uri}` : null)),
  ]);
}

function mediaLines(card: CardFields, photos: PhotoData): string[] {
  const lines: string[] = [];
  for (const [, media] of ranked(card.media)) {
    const uri = media.blobId ? photos.get(media.blobId) : media.uri;
    if (uri) lines.push(`${media.kind === 'logo' ? 'LOGO' : 'PHOTO'}:${uri}`);
  }
  return lines;
}

/** One card as vCard 4.0 text, lines joined with CRLF. */
export function cardToVcard(card: CardFields, photos: PhotoData = new Map()): string {
  const body = [...identityLines(card), ...contactLines(card), ...workLines(card), ...extraLines(card), ...mediaLines(card, photos)];
  if (card.updated) body.push(`REV:${card.updated.replace(/[-:]/gu, '').replace(/\.\d+/u, '')}`);
  return ['BEGIN:VCARD', 'VERSION:4.0', 'PRODID:-//Aird//Contacts//EN', ...body.map(foldLine), 'END:VCARD'].join('\r\n');
}

/** Many cards as one .vcf file. */
export function cardsToVcf(cards: readonly CardFields[], photos: PhotoData = new Map()): string {
  return `${cards.map((card) => cardToVcard(card, photos)).join('\r\n')}\r\n`;
}
