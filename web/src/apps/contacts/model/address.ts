// Postal addresses laid out the way each country writes them, and country
// names in the reader's language (Intl), so an Indian address reads
// "Bengaluru 560001, Karnataka" and a German one "10115 Berlin".
import type { Address, AddressComponent } from './card';

/** ISO 3166-1 alpha-2 codes, for the country picker. */
export const COUNTRY_CODES: readonly string[] = (
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO ' +
  'JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR ' +
  'MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO ' +
  'RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV ' +
  'TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ');

const names = new Map<string, Intl.DisplayNames | null>();

function displayNames(locale: string): Intl.DisplayNames | null {
  if (!names.has(locale)) {
    try {
      names.set(locale, new Intl.DisplayNames([locale], { type: 'region' }));
    } catch {
      names.set(locale, null);
    }
  }
  return names.get(locale) ?? null;
}

export function countryName(code: string, locale: string): string {
  try {
    return displayNames(locale)?.of(code.toUpperCase()) ?? code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

let byName: Map<string, string> | null = null;

const ALIASES: Readonly<Record<string, string>> = {
  usa: 'US',
  'u.s.a.': 'US',
  'united states of america': 'US',
  uk: 'GB',
  'u.k.': 'GB',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
  'great britain': 'GB',
  bharat: 'IN',
  deutschland: 'DE',
  españa: 'ES',
  'the netherlands': 'NL',
  holland: 'NL',
};

/** A country code for a written country ("India", "IN", "United States"), or ''. */
export function countryCodeFor(text: string): string {
  const value = text.trim();
  if (!value) return '';
  if (/^[A-Za-z]{2}$/u.test(value) && COUNTRY_CODES.includes(value.toUpperCase())) return value.toUpperCase();
  const lower = value.toLowerCase();
  if (ALIASES[lower]) return ALIASES[lower];
  if (!byName) {
    byName = new Map();
    for (const code of COUNTRY_CODES) byName.set(countryName(code, 'en').toLowerCase(), code);
  }
  return byName.get(lower) ?? '';
}

/** Address parts the editor shows, in the order the country writes them. */
export type AddressField = 'street' | 'extra' | 'locality' | 'region' | 'postcode' | 'country';

// Lines of fields, per country; the rest of the world uses DEFAULT.
const DEFAULT: readonly (readonly AddressField[])[] = [['street'], ['extra'], ['locality', 'region', 'postcode'], ['country']];
const POSTCODE_FIRST: readonly (readonly AddressField[])[] = [['street'], ['extra'], ['postcode', 'locality'], ['region'], ['country']];
const LAYOUTS: Readonly<Record<string, readonly (readonly AddressField[])[]>> = {
  IN: [['street'], ['extra'], ['locality', 'postcode'], ['region'], ['country']],
  GB: [['street'], ['extra'], ['locality'], ['region'], ['postcode'], ['country']],
  IE: [['street'], ['extra'], ['locality'], ['region'], ['postcode'], ['country']],
  JP: [['postcode'], ['region', 'locality'], ['street'], ['extra'], ['country']],
  CN: [['country'], ['region', 'locality'], ['street'], ['extra'], ['postcode']],
  KR: [['country'], ['region', 'locality'], ['street'], ['extra'], ['postcode']],
  BR: [['street'], ['extra'], ['locality', 'region'], ['postcode'], ['country']],
  AU: [['street'], ['extra'], ['locality', 'region', 'postcode'], ['country']],
  CA: [['street'], ['extra'], ['locality', 'region', 'postcode'], ['country']],
  US: [['street'], ['extra'], ['locality', 'region', 'postcode'], ['country']],
};
for (const code of ['DE', 'AT', 'CH', 'FR', 'BE', 'NL', 'LU', 'DK', 'NO', 'SE', 'FI', 'IS', 'ES', 'PT', 'IT', 'PL', 'CZ', 'SK', 'HU', 'SI', 'HR', 'RO', 'BG', 'GR', 'TR', 'RU', 'UA', 'IL', 'MX', 'AR', 'CL']) {
  if (!LAYOUTS[code]) (LAYOUTS as Record<string, readonly (readonly AddressField[])[]>)[code] = POSTCODE_FIRST;
}

export function addressLayout(countryCode: string | undefined): readonly (readonly AddressField[])[] {
  return LAYOUTS[(countryCode ?? '').toUpperCase()] ?? DEFAULT;
}

/** The editor's view of an address: one text per field. */
export type AddressForm = Readonly<Record<AddressField, string>>;

const FIELD_KINDS: Readonly<Record<AddressField, readonly string[]>> = {
  street: ['number', 'name', 'block', 'subblock', 'district', 'subdistrict', 'landmark', 'direction'],
  extra: ['postOfficeBox', 'apartment', 'room', 'floor', 'building'],
  locality: ['locality'],
  region: ['region'],
  postcode: ['postcode'],
  country: ['country'],
};

function joinParts(parts: readonly AddressComponent[], kinds: readonly string[]): string {
  return parts
    .filter((part) => kinds.includes(part.kind))
    .map((part) => part.value.trim())
    .filter(Boolean)
    .join(' ');
}

export function addressForm(address: Address | undefined): AddressForm {
  const parts = address?.components ?? [];
  return {
    street: joinParts(parts, FIELD_KINDS.street),
    extra: joinParts(parts, FIELD_KINDS.extra),
    locality: joinParts(parts, FIELD_KINDS.locality),
    region: joinParts(parts, FIELD_KINDS.region),
    postcode: joinParts(parts, FIELD_KINDS.postcode),
    country: joinParts(parts, FIELD_KINDS.country),
  };
}

const WRITE_KIND: Readonly<Record<AddressField, string>> = { street: 'name', extra: 'apartment', locality: 'locality', region: 'region', postcode: 'postcode', country: 'country' };

/** Components for the edited fields. Parts the form shows replace theirs; others (a separator, a landmark kept apart) stay only when their field is unchanged. */
export function componentsFrom(form: AddressForm, before: Address | undefined): AddressComponent[] {
  const old = addressForm(before);
  const kept = before?.components ?? [];
  const out: AddressComponent[] = [];
  const order: readonly AddressField[] = ['extra', 'street', 'locality', 'region', 'postcode', 'country'];
  for (const field of order) {
    const text = form[field].trim();
    if (text === old[field] && kept.some((part) => FIELD_KINDS[field].includes(part.kind))) {
      out.push(...kept.filter((part) => FIELD_KINDS[field].includes(part.kind)));
      continue;
    }
    if (text) out.push({ kind: WRITE_KIND[field], value: text });
  }
  return out;
}

/** The address as lines for display, in the country's order. */
export function addressLines(address: Address, locale: string): string[] {
  if (!address.components?.length && address.full) return address.full.split(/\r?\n/u).filter(Boolean);
  const form = addressForm(address);
  const code = address.countryCode || countryCodeFor(form.country);
  const country = form.country || (address.countryCode ? countryName(address.countryCode, locale) : '');
  const values: AddressForm = { ...form, country };
  const lines: string[] = [];
  for (const line of addressLayout(code)) {
    const words = line.map((field) => values[field].trim()).filter(Boolean);
    if (!words.length) continue;
    // "City, Region 12345" for the default layout; spaces elsewhere.
    if (line.length === 3 && line[0] === 'locality' && line[1] === 'region') {
      const [city, region, post] = line.map((field) => values[field].trim());
      lines.push([[city, region].filter(Boolean).join(', '), post].filter(Boolean).join(' '));
    } else lines.push(words.join(' '));
  }
  return lines;
}

/** A link that opens the address on a map (OpenStreetMap: no account, no tracking). */
export function mapUrl(address: Address, locale: string): string {
  const text = addressLines(address, locale).join(', ');
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(text)}`;
}
