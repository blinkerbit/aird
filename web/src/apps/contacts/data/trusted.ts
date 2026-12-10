// Trusted senders: a book of addresses whose mail is trusted. Stalwart already
// counts anyone in your contacts as a trusted sender for spam; Mail shows
// images from them. Trusting someone who isn't a contact yet adds them to
// this book, which is made the first time it's needed.
import { getEngine } from '@engine';
import { getSetting, setSetting } from '@shell';
import { newUid, CARD_TYPE } from '../model/card';
import { createBook } from './books';
import { creationId } from './changes';

/** Account setting: the Trusted senders book of each JMAP account. */
export const TRUSTED_SETTING = 'contacts.trustedBooks';

export interface Sender {
  readonly email: string;
  readonly name?: string;
}

export function trustedBookId(account: string): string | null {
  const map = getSetting<Readonly<Record<string, string>> | null | undefined>(TRUSTED_SETTING);
  return map?.[account] ?? null;
}

async function bookExists(account: string, id: string): Promise<boolean> {
  const [result] = await getEngine().jmap([['AddressBook/get', { accountId: account, ids: [id], properties: ['id'] }]]);
  return Array.isArray(result?.list) && result.list.length > 0;
}

/** The Trusted senders book's id, made now if there is none. */
export async function ensureTrustedBook(account: string, name: string): Promise<string> {
  const known = trustedBookId(account);
  if (known && (await bookExists(account, known))) return known;
  const id = await createBook(account, name, name);
  if (!id) throw new Error('The Trusted senders book was not created.');
  const map = getSetting<Readonly<Record<string, string>> | null | undefined>(TRUSTED_SETTING) ?? {};
  await setSetting(TRUSTED_SETTING, { ...map, [account]: id });
  return id;
}

/** Addresses (lower case) that some card in the account already has. */
export async function knownAddresses(account: string, emails: readonly string[]): Promise<Set<string>> {
  const engine = getEngine();
  const wanted = emails.map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (!wanted.length) return new Set();
  const [query] = await engine.jmap([['ContactCard/query', { accountId: account, filter: { operator: 'OR', conditions: wanted.map((email) => ({ email })) }, limit: 500 }]]);
  const ids = Array.isArray(query?.ids) ? (query.ids as string[]) : [];
  if (!ids.length) return new Set();
  const [got] = await engine.jmap([['ContactCard/get', { accountId: account, ids, properties: ['emails'] }]]);
  const found = new Set<string>();
  const list = Array.isArray(got?.list) ? (got.list as { emails?: Readonly<Record<string, { address?: string }>> }[]) : [];
  for (const card of list) for (const email of Object.values(card.emails ?? {})) if (email.address) found.add(email.address.trim().toLowerCase());
  return new Set(wanted.filter((email) => found.has(email)));
}

export interface Trusted {
  /** Ids of the cards made (for Undo). */
  readonly created: string[];
  /** Senders who were contacts already, and so trusted before. */
  readonly already: number;
}

/** Trust these senders: anyone not already a contact is added to the Trusted senders book. */
export async function trustSenders(account: string, senders: readonly Sender[], bookName: string, label: string): Promise<Trusted> {
  const known = await knownAddresses(
    account,
    senders.map((sender) => sender.email),
  );
  const fresh = senders.filter((sender, index) => {
    const email = sender.email.trim().toLowerCase();
    return email && !known.has(email) && senders.findIndex((other) => other.email.trim().toLowerCase() === email) === index;
  });
  if (!fresh.length) return { created: [], already: known.size };
  const book = await ensureTrustedBook(account, bookName);
  const create: Record<string, Record<string, unknown>> = {};
  for (const sender of fresh) {
    create[creationId('t')] = {
      '@type': 'Card',
      version: '1.0',
      uid: newUid(),
      addressBookIds: { [book]: true },
      ...(sender.name?.trim() ? { name: { full: sender.name.trim() } } : {}),
      emails: { e1: { address: sender.email.trim() } },
    };
  }
  const outcome = await getEngine().change({ source: 'jmap', account, type: CARD_TYPE, create, label }).done;
  return { created: Object.values(outcome.created), already: known.size };
}
