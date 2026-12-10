// Names in a message open a person card: copy the address, write to them,
// find their mail, and add them to contacts (or see that they're there).
// Contacts are looked up once per address per visit, in one request for all
// the addresses a message shows.
import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { signal } from '@preact/signals';
import { CAPABILITIES, getEngine } from '@engine';
import { PersonName } from '@kit/person';
import type { MenuItem } from '@kit/menu';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { EmailAddress } from '../data/types';
import { composeValue } from '../state/compose-route';
import { go, routeUrl } from '../state/route';
import { mailView } from '../state/context';

type Args = Readonly<Record<string, unknown>>;

export interface KnownContact {
  readonly id: string;
  readonly accountId: string;
  readonly name: string;
  readonly organization: string | null;
}

/** Address (lower case) → the contact with it, null for none; absent while unknown. */
const known = signal<ReadonlyMap<string, KnownContact | null>>(new Map());
const asked = new Set<string>();

function contactsAccount(): string | null {
  return getEngine().session.value?.primaryAccounts[CAPABILITIES.contacts] ?? null;
}

function cardName(card: Args): string {
  const name = card.name as Args | undefined;
  if (typeof name?.full === 'string' && name.full.trim()) return name.full.trim();
  const parts = Array.isArray(name?.components) ? (name.components as Args[]) : [];
  return parts.map((part) => (typeof part.value === 'string' ? part.value : '')).filter(Boolean).join(' ');
}

function cardOrganization(card: Args): string | null {
  const orgs = card.organizations as Readonly<Record<string, Args>> | undefined;
  const first = orgs ? Object.values(orgs)[0] : undefined;
  return typeof first?.name === 'string' && first.name.trim() ? first.name.trim() : null;
}

function cardHas(card: Args, address: string): boolean {
  const emails = (card.emails ?? {}) as Readonly<Record<string, Args>>;
  return Object.values(emails).some((email) => typeof email.address === 'string' && email.address.trim().toLowerCase() === address);
}

/** Look the addresses up in the person's contacts (each once per visit). */
export async function lookUpContacts(addresses: readonly string[]): Promise<void> {
  const accountId = contactsAccount();
  const fresh = [...new Set(addresses.map((address) => address.toLowerCase()))].filter((address) => address.includes('@') && !asked.has(address)).slice(0, 20);
  if (!accountId || !fresh.length) return;
  for (const address of fresh) asked.add(address);
  try {
    const answers = await getEngine().jmap(
      fresh.flatMap((address, index) => [
        ['ContactCard/query', { accountId, filter: { email: address }, limit: 5 }] as const,
        ['ContactCard/get', { accountId, '#ids': { resultOf: index * 2, path: '/ids' }, properties: ['id', 'name', 'emails', 'organizations'] }] as const,
      ]),
    );
    const next = new Map(known.value);
    fresh.forEach((address, index) => {
      const list = (answers[index * 2 + 1]?.list ?? []) as Args[];
      // The filter may not be understood: the card must really have the address.
      const card = list.find((item) => cardHas(item, address));
      next.set(address, card ? { id: String(card.id), accountId, name: cardName(card), organization: cardOrganization(card) } : null);
    });
    known.value = next;
  } catch {
    // Without contacts the card still offers everything else.
    for (const address of fresh) asked.delete(address);
  }
}

/** The person's default address book (the one marked default, else the first). */
async function defaultBook(accountId: string): Promise<string | null> {
  const [answer] = await getEngine().jmap([['AddressBook/get', { accountId, ids: null, properties: ['id', 'isDefault', 'myRights'] }]]);
  const books = (answer?.list ?? []) as Args[];
  const writable = books.filter((book) => (book.myRights as Args | undefined)?.mayAddItems !== false);
  const book = writable.find((item) => item.isDefault === true) ?? writable[0];
  return book ? String(book.id) : null;
}

/** Add someone to the default address book; Undo removes them again. */
export async function addContact(person: EmailAddress): Promise<void> {
  const accountId = contactsAccount();
  const book = accountId ? await defaultBook(accountId) : null;
  if (!accountId || !book) throw new Error(t('mail.person.noAddressBook'));
  const address = person.email.trim();
  const card = {
    '@type': 'Card',
    version: '1.0',
    addressBookIds: { [book]: true },
    ...(person.name?.trim() ? { name: { '@type': 'Name', full: person.name.trim() } } : {}),
    emails: { e1: { '@type': 'EmailAddress', address } },
  };
  const [answer] = await getEngine().jmap([['ContactCard/set', { accountId, create: { c1: card } }]]);
  const created = (answer?.created as Readonly<Record<string, Args>> | undefined)?.c1;
  if (!created) {
    const why = (answer?.notCreated as Readonly<Record<string, Args>> | undefined)?.c1;
    throw new Error(typeof why?.description === 'string' ? why.description : t('mail.person.addFailed'));
  }
  const id = String(created.id);
  const lower = address.toLowerCase();
  known.value = new Map(known.value).set(lower, { id, accountId, name: person.name ?? '', organization: null });
  toast({
    message: t('mail.person.added', { name: person.name || address }),
    tone: 'success',
    undo: async () => {
      await getEngine().jmap([['ContactCard/set', { accountId, destroy: [id] }]]);
      known.value = new Map(known.value).set(lower, null);
    },
  });
}

async function copyAddress(address: string): Promise<void> {
  await navigator.clipboard.writeText(address);
  toast({ message: t('mail.person.copied'), tone: 'success' });
}

/** What the person card offers for an address. */
export function personActions(person: EmailAddress, contact: KnownContact | null | undefined): MenuItem[] {
  const address = person.email;
  const view = mailView.peek();
  return [
    { id: 'copy', label: t('mail.person.copy'), icon: 'copy', run: () => copyAddress(address) },
    {
      id: 'write',
      label: t('mail.person.write'),
      icon: 'square-pen',
      run: () => {
        const mailto = `mailto:${encodeURIComponent(address).replace(/%40/g, '@')}`;
        const value = composeValue({ mode: 'mailto', account: null, emailId: null, mailto });
        if (view) go(view.route, { compose: value });
        else navigate(routeUrl({ compose: value }));
      },
    },
    { id: 'find', label: t('mail.person.find'), icon: 'search', run: () => navigate(routeUrl({ account: view?.route.account ?? null, q: `from:${address}`, scope: 'everything' })) },
    ...(contact === null ? [{ id: 'add', label: t('mail.person.add'), icon: 'user-plus', run: () => addContact(person) }] : []),
  ];
}

/** The status line under the name: in contacts (and where they work). */
function statusOf(contact: KnownContact | null | undefined): string | undefined {
  if (!contact) return undefined;
  return contact.organization ? t('mail.person.inContactsAt', { organization: contact.organization }) : t('mail.person.inContacts');
}

/** A name (or address) in a message that opens the person card. */
export function Person({ person, children, class: className }: Readonly<{ person: EmailAddress; children?: ComponentChildren; class?: string }>) {
  const contact = known.value.get(person.email.toLowerCase());
  return (
    <PersonName person={{ email: person.email, ...(person.name ? { name: person.name } : {}) }} status={statusOf(contact)} actions={personActions(person, contact)} class={className}>
      {children}
    </PersonName>
  );
}

/** Look up a message's addresses when it opens. */
export function useContactsFor(addresses: readonly (EmailAddress | null | undefined)[]): void {
  const key = addresses.map((address) => address?.email.toLowerCase() ?? '').join(',');
  useEffect(() => {
    void lookUpContacts(addresses.flatMap((address) => (address ? [address.email] : [])));
  }, [key]);
}
