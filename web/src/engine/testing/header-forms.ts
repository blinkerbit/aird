// Which header forms the server takes (RFC 8621 §4.1.2). Headers that RFC 5322
// or RFC 2369 define take only their own forms; any other header takes every
// form. Stalwart refuses a whole Email/get over one wrong form, so FakeJmap does
// too, and sections' tests catch it (table first written by the Mail session).

export type HeaderForm = 'raw' | 'text' | 'addresses' | 'groupedaddresses' | 'messageids' | 'date' | 'urls';

const FORMS: readonly HeaderForm[] = ['raw', 'text', 'addresses', 'groupedaddresses', 'messageids', 'date', 'urls'];
const RAW: readonly HeaderForm[] = ['raw'];
const TEXT: readonly HeaderForm[] = ['raw', 'text'];
const ADDRESSES: readonly HeaderForm[] = ['raw', 'addresses', 'groupedaddresses'];
const IDS: readonly HeaderForm[] = ['raw', 'messageids'];
const DATE: readonly HeaderForm[] = ['raw', 'date'];
const URLS: readonly HeaderForm[] = ['raw', 'urls'];

/** Headers RFC 5322 and RFC 2369 define (lower case), and the forms each takes. */
export const DEFINED_HEADER_FORMS: Readonly<Record<string, readonly HeaderForm[]>> = {
  date: DATE,
  'resent-date': DATE,
  from: ADDRESSES,
  sender: ADDRESSES,
  'reply-to': ADDRESSES,
  to: ADDRESSES,
  cc: ADDRESSES,
  bcc: ADDRESSES,
  'resent-from': ADDRESSES,
  'resent-sender': ADDRESSES,
  'resent-to': ADDRESSES,
  'resent-cc': ADDRESSES,
  'resent-bcc': ADDRESSES,
  'message-id': IDS,
  'in-reply-to': IDS,
  references: IDS,
  'resent-message-id': IDS,
  subject: TEXT,
  comments: TEXT,
  keywords: TEXT,
  'return-path': RAW,
  received: RAW,
  'list-help': URLS,
  'list-unsubscribe': URLS,
  'list-subscribe': URLS,
  'list-post': URLS,
  'list-owner': URLS,
  'list-archive': URLS,
};

const PROPERTY = /^header:([A-Za-z0-9-]+)(?::as([A-Za-z]+))?(?::all)?$/;

/**
 * Why the server would refuse this property, or null when it takes it.
 * Properties that aren't headers ('subject', 'bodyValues') are fine here.
 */
export function headerFormProblem(property: string): string | null {
  if (!property.startsWith('header:')) return null;
  const match = PROPERTY.exec(property);
  if (!match) return 'not a header property';
  const name = (match[1] ?? '').toLowerCase();
  const form = (match[2] ?? 'raw').toLowerCase() as HeaderForm;
  if (!FORMS.includes(form)) return `unknown form as${match[2] ?? ''}`;
  const allowed = DEFINED_HEADER_FORMS[name];
  if (allowed && !allowed.includes(form)) return `${match[1] ?? name} takes only ${allowed.join(', ')}`;
  return null;
}
