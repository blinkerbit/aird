// The Contacts screen against the engine and a fake JMAP server: the A–Z
// list, the person page, editing (only what changed is sent, nothing else is
// lost), groups, search, and the section's manifest, actions and search.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import manifest from './manifest';

const nav = vi.hoisted(() => ({ to: null as ((url: string) => void) | null, urls: [] as string[], searches: [] as string[] }));

vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    openCommandBar: (text = '') => {
      nav.searches.push(text);
    },
    useMe: () => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false },
      plugins: {},
      flags: {},
      mail: { primary: 'ana@example.com', shared: [] },
    }),
  };
});

const BOOK = {
  id: 'b',
  name: 'Personal',
  isDefault: true,
  sortOrder: 0,
  shareWith: null,
  myRights: { mayRead: true, mayWrite: true, mayDelete: true, mayShare: true, maySetMetadata: true },
};

const card = (id: string, given: string, family: string, extra: Record<string, unknown> = {}) => ({
  id,
  uid: `urn:uuid:${id}`,
  '@type': 'Card',
  version: '1.0',
  addressBookIds: { b: true },
  name: { full: `${given} ${family}`, components: [{ kind: 'given', value: given }, { kind: 'surname', value: family }], isOrdered: true },
  ...extra,
});

function seed(): FakeJmap {
  const server = new FakeJmap();
  server.put('AddressBook', [{ ...BOOK, shareWith: { p2: { mayRead: true, mayWrite: false, mayDelete: false, mayShare: false } } }]);
  server.put('ContactCard', [
    card('c1', 'Priya', 'Nair', {
      emails: { e1: { address: 'priya@client.example', contexts: { work: true } } },
      phones: { p1: { number: '+91 22 5550 0101', features: { voice: true } } },
      organizations: { o1: { name: 'Client Example Ltd' } },
      keywords: { Clients: true },
      addresses: { a1: { contexts: { work: true }, countryCode: 'IN', timeZone: 'Asia/Kolkata', components: [{ kind: 'locality', value: 'Mumbai' }, { kind: 'country', value: 'India' }] } },
      cryptoKeys: { k1: { uri: 'https://keys.example/priya.asc' } },
      'example.com:custom': { kept: true },
    }),
    card('c2', 'Ben', 'Brooks', { emails: { e1: { address: 'ben@harbour.example' } }, titles: { t1: { name: 'Editor' } } }),
    card('c3', 'Cleo', 'Chen', { anniversaries: { d1: { kind: 'birth', date: { '@type': 'PartialDate', year: 1990, month: 3, day: 9 } } } }),
    { id: 'g1', uid: 'urn:uuid:g1', '@type': 'Card', version: '1.0', kind: 'group', addressBookIds: { b: true }, name: { full: 'Book club' }, members: { 'urn:uuid:c2': true } },
  ]);
  return server;
}

/** A card with every kind of field the person page shows. */
const MIRA = card('c5', 'Mira', 'Patel', {
  emails: { e1: { address: 'mira@studio.example', contexts: { private: true } } },
  phones: { p1: { number: '+49 30 1234 5678', features: { mobile: true } } },
  onlineServices: { s1: { service: 'Mastodon', user: '@mira@social.example', uri: 'https://social.example/@mira' } },
  links: { l1: { uri: 'https://mira.example' } },
  addresses: { a1: { countryCode: 'DE', components: [{ kind: 'name', value: 'Hauptstraße' }, { kind: 'number', value: '5' }, { kind: 'postcode', value: '10115' }, { kind: 'locality', value: 'Berlin' }, { kind: 'country', value: 'Germany' }] } },
  organizations: { o1: { name: 'Studio Patel', units: [{ name: 'Design' }] } },
  titles: { t1: { kind: 'title', name: 'Founder' } },
  anniversaries: { d1: { kind: 'birth', date: { '@type': 'PartialDate', year: 1990, month: 3, day: 9 } }, d2: { kind: 'wedding', date: { '@type': 'PartialDate', month: 6, day: 1 } } },
  nicknames: { k1: { name: 'Mi' } },
  speakToAs: { pronouns: { p1: { pronouns: 'she/her' } } },
  preferredLanguages: { l1: { language: 'de' }, l2: { language: 'en' } },
  notes: { n1: { note: 'Prefers calls' } },
  relatedTo: { 'urn:uuid:c2': { relation: { friend: true } } },
  calendars: { k1: { kind: 'calendar', uri: 'https://cal.example/mira.ics' } },
  schedulingAddresses: { s1: { uri: 'mailto:mira@studio.example' } },
  cryptoKeys: { k1: { uri: 'https://keys.example/mira.asc' } },
  keywords: { Friends: true },
});

async function screenModule() {
  const route = manifest.routes[0];
  if (!route) throw new Error('no route');
  return (await route.load()).default;
}

// Load the screen once up front, so the first test isn't timed on that too.
beforeAll(async () => {
  await screenModule();
}, 30_000);

function Routed({ Screen, initial }: Readonly<{ Screen: Awaited<ReturnType<typeof screenModule>>; initial: Record<string, string> }>) {
  const [query, setQuery] = useState(initial);
  nav.to = (url) => setQuery(Object.fromEntries(new URL(url, 'http://aird.test').searchParams));
  return <Screen params={{}} query={query} />;
}

/** Render the screen against the seeded server; `prepare` adds to the seed first. */
async function show(initial: Record<string, string> = {}, prepare?: (server: FakeJmap) => void) {
  const server = seed();
  prepare?.(server);
  startTestEngine({ server });
  const Screen = await screenModule();
  render(
    <>
      <Routed Screen={Screen} initial={initial} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

function rowNames(): string[] {
  const list = screen.getByRole('listbox', { name: 'Contacts' });
  return within(list)
    .getAllByRole('option')
    .map((row) => row.querySelector('.contacts-row-name')?.textContent ?? '');
}

describe('contacts screen', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    nav.searches = [];
    toasts.value = [];
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60);
  });
  afterEach(() => {
    stopEngine();
    vi.unstubAllGlobals();
  });

  it('lists people A–Z with letter headings, leaving groups to the side list', async () => {
    await show();
    await screen.findByText('Priya Nair');
    expect(rowNames()).toEqual(['Ben Brooks', 'Cleo Chen', 'Priya Nair']);
    expect(screen.getByText('3 contacts')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Jump to letter' }).textContent).toBe('BCP');
    const aside = screen.getByRole('navigation', { name: 'Address books and groups' });
    expect(within(aside).getByRole('button', { name: /^Book club/ })).toBeTruthy();
    expect(within(aside).getByRole('button', { name: /^Clients/ })).toBeTruthy();
  });

  it('searches as you type and filters by company', async () => {
    await show();
    await screen.findByText('Priya Nair');
    fireEvent.input(screen.getByRole('searchbox', { name: 'Search contacts' }), { target: { value: 'cle' } });
    await waitFor(() => expect(rowNames()).toEqual(['Cleo Chen']));
    fireEvent.input(screen.getByRole('searchbox', { name: 'Search contacts' }), { target: { value: '5550 0101' } });
    await waitFor(() => expect(rowNames()).toEqual(['Priya Nair']));
  });

  it('opens a person page with every way to reach them', async () => {
    await show();
    fireEvent.click(await screen.findByText('Priya Nair'));
    expect(nav.urls).toContain('/contacts?account=a1&card=c1');
    const page = await screen.findByRole('article', { name: 'Priya Nair' });
    expect(within(page).getByRole('heading', { level: 2, name: 'Priya Nair' })).toBeTruthy();
    expect(within(page).getByRole('button', { name: 'priya@client.example' })).toBeTruthy();
    expect(within(page).getByRole('link', { name: '+91 22 5550 0101' }).getAttribute('href')).toBe('tel:+912255500101');
    expect(within(page).getAllByText('Client Example Ltd').length).toBeGreaterThan(0);
    expect(within(page).getByRole('button', { name: 'Edit contact' })).toBeTruthy();
    const print = vi.fn();
    vi.stubGlobal('print', print);
    fireEvent.click(within(page).getByRole('button', { name: 'Print' }));
    expect(print).toHaveBeenCalled();
  });

  it('shows every JSContact field on the person page, addresses in the country’s order', async () => {
    const club = { id: 'g1', uid: 'urn:uuid:g1', '@type': 'Card', version: '1.0', kind: 'group', addressBookIds: { b: true }, name: { full: 'Book club' }, members: { 'urn:uuid:c2': true, 'urn:uuid:c5': true } };
    await show({ card: 'c5' }, (fake) => fake.put('ContactCard', [MIRA, club]));
    const page = await screen.findByRole('article', { name: 'Mira Patel' }, { timeout: 4000 });
    const section = (name: string) => within(page).getByRole('region', { name });
    expect(section('Contact').textContent).toContain('Email · Homemira@studio.example');
    expect(section('Contact').textContent).toContain('Phone · Mobile+49 30 1234 5678');
    expect(within(section('Contact')).getByRole('link', { name: '@mira@social.example' }).getAttribute('href')).toBe('https://social.example/@mira');
    expect(within(section('Contact')).getByRole('link', { name: 'mira.example' }).getAttribute('href')).toBe('https://mira.example');
    expect(within(section('Addresses')).getByRole('link', { name: 'Map' }).getAttribute('href')).toContain(encodeURIComponent('Hauptstraße 5, 10115 Berlin, Germany'));
    expect(section('Work').textContent).toContain('Studio Patel · Design');
    expect(section('Work').textContent).toContain('Founder');
    expect(section('Dates').textContent).toMatch(/BirthdayMarch 9, 1990\d+ years old/u);
    expect(section('Dates').textContent).toContain('AnniversaryJune 1');
    for (const text of ['NicknameMi', 'Pronounsshe/her', 'LanguagesGerman, English', 'NotesPrefers calls']) expect(section('About').textContent).toContain(text);
    for (const text of ['GroupsBook club', 'CategoriesFriends']) expect(section('Groups and categories').textContent).toContain(text);
    // The book's name shows once the address books have loaded.
    await waitFor(() => expect(section('Groups and categories').textContent).toContain('Address bookPersonal'));
    expect(section('Related people').textContent).toContain('FriendBen Brooks');
    expect(within(section('Calendars and keys')).getByRole('link', { name: 'cal.example/mira.ics' })).toBeTruthy();
    expect(section('Calendars and keys').textContent).toContain('Invitations tomira@studio.example');
    expect(section('Calendars and keys').textContent).toContain('Keyhttps://keys.example/mira.asc');
  });

  it('edits a contact, sending only what changed and keeping fields the form does not show', async () => {
    const server = await show({ card: 'c1' });
    const page = await screen.findByRole('article', { name: 'Priya Nair' });
    fireEvent.click(within(page).getByRole('button', { name: 'Edit contact' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit Priya Nair' });
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Job title' }), { target: { value: 'Lead designer' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.get('ContactCard', 'c1')?.titles).toEqual({ t1: { kind: 'title', name: 'Lead designer' } }));
    const saved = server.get('ContactCard', 'c1');
    expect(saved?.['example.com:custom']).toEqual({ kept: true });
    expect(saved?.cryptoKeys).toEqual({ k1: { uri: 'https://keys.example/priya.asc' } });
    expect(saved?.phones).toEqual({ p1: { number: '+91 22 5550 0101', features: { voice: true } } });
    const sets = server.requests.flatMap((request) => request.methodCalls).filter(([method]) => method === 'ContactCard/set');
    expect(sets.at(-1)?.[1]).toMatchObject({ update: { c1: { titles: { t1: { kind: 'title', name: 'Lead designer' } } } } });
    expect(Object.keys((sets.at(-1)?.[1] as { update: Record<string, object> }).update.c1 ?? {})).toEqual(['titles']);
    await waitFor(() => expect(within(screen.getByRole('article', { name: 'Priya Nair' })).getByText('Lead designer')).toBeTruthy());
  });

  it('creates a contact in the default book, suggesting companies already in the contacts', async () => {
    const server = await show();
    await screen.findByText('Priya Nair');
    fireEvent.click(screen.getByRole('button', { name: 'New contact' }));
    const dialog = await screen.findByRole('dialog', { name: 'New contact' });
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'First name' }), { target: { value: 'Dana' } });
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Last name' }), { target: { value: 'Diaz' } });
    // Companies already in the contacts are suggested while typing.
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Company' }), { target: { value: 'client ex' } });
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'Companies in your contacts' })).getByRole('button', { name: /Client Example Ltd/u }));
    expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Company' }).value).toBe('Client Example Ltd');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.all('ContactCard').some((item) => (item.name as { full?: string } | undefined)?.full === 'Dana Diaz')).toBe(true));
    const created = server.all('ContactCard').find((item) => (item.name as { full?: string } | undefined)?.full === 'Dana Diaz');
    expect(created?.addressBookIds).toEqual({ b: true });
    expect(created?.organizations).toEqual({ o1: { name: 'Client Example Ltd' } });
    expect(created?.uid).toMatch(/^urn:uuid:/u);
  });

  it('opens a new contact filled in from the address, for links from Mail', async () => {
    const server = await show({ new: '1', email: 'new@sender.example', name: 'Nia Sender' });
    const dialog = await screen.findByRole('dialog', { name: 'New contact' }, { timeout: 4000 });
    const values = within(dialog).getAllByRole<HTMLInputElement>('textbox').map((input) => input.value);
    expect(values).toEqual(expect.arrayContaining(['Nia Sender', 'new@sender.example']));
    expect(nav.urls.at(-1)).toBe('/contacts');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.all('ContactCard').find((item) => JSON.stringify(item.emails ?? {}).includes('new@sender.example'))?.name).toEqual({ full: 'Nia Sender' }));
  });

  it('shows a group with its members and mails all of them', async () => {
    await show({ card: 'g1' });
    const page = await screen.findByRole('article', { name: 'Book club' }, { timeout: 4000 });
    expect(within(page).getByText('1 member')).toBeTruthy();
    expect(within(page).getByText('Ben Brooks')).toBeTruthy();
    fireEvent.click(within(page).getByRole('button', { name: 'Email everyone' }));
    expect(nav.urls.at(-1)).toBe('/mail?compose=1&to=ben%40harbour.example');
  });

  it('says so when the open contact is gone', async () => {
    await show({ card: 'missing' });
    expect(await screen.findByText("This contact isn't here any more")).toBeTruthy();
  });
});

const aside = () => screen.getByRole('navigation', { name: 'Address books and groups' });

/** The list and the address books have loaded. */
async function loaded(): Promise<void> {
  await screen.findByText('Priya Nair', {}, { timeout: 4000 });
  await within(await screen.findByRole('navigation', { name: 'Address books and groups' })).findByRole('button', { name: /^Personal/ }, { timeout: 4000 });
}

async function chooseFromMenu(menuLabel: string, item: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name: menuLabel }));
  fireEvent.click(await screen.findByRole('menuitem', { name: item }));
}

function undoLastToast() {
  const undo = screen.getAllByRole('button', { name: 'Undo' }).at(-1);
  if (!undo) throw new Error('no Undo');
  fireEvent.click(undo);
}

describe('contacts tools', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    nav.searches = [];
    toasts.value = [];
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60);
  });
  afterEach(() => {
    stopEngine();
    vi.unstubAllGlobals();
  });

  it('manages address books: create, rename, share and delete', async () => {
    const server = await show();
    await loaded();
    fireEvent.click(within(aside()).getByRole('button', { name: 'New address book' }));
    let dialog = await screen.findByRole('dialog', { name: 'New address book' });
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Work' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(server.all('AddressBook').map((book) => book.name)).toContain('Work'));
    const work = server.all('AddressBook').find((book) => book.name === 'Work');

    await within(aside()).findByRole('button', { name: /^Work/ });
    await chooseFromMenu('More for Work', 'Save new contacts here');
    expect(await screen.findByText('New contacts now go to Work')).toBeTruthy();
    const calls = server.requests.flatMap((request) => request.methodCalls);
    expect(calls.some(([method, args]) => method === 'AddressBook/set' && args.onSuccessSetIsDefault === work?.id)).toBe(true);

    await chooseFromMenu('More for Personal', 'Rename and share…');
    dialog = await screen.findByRole('dialog', { name: 'Address book: Personal' });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Access for Account p2' }), { target: { value: 'write' } });
    await waitFor(() => expect(server.get('AddressBook', 'b')?.shareWith).toEqual({ p2: { mayRead: true, mayWrite: true, mayDelete: true, mayShare: false } }));
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Access for Account p2' }), { target: { value: 'manage' } });
    await waitFor(() => expect(server.get('AddressBook', 'b')?.shareWith).toEqual({ p2: { mayRead: true, mayWrite: true, mayDelete: true, mayShare: true } }));
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Home' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.get('AddressBook', 'b')?.name).toBe('Home'));

    await within(aside()).findByRole('button', { name: /^Work/ });
    await chooseFromMenu('More for Work', 'Delete…');
    const confirm = await screen.findByRole('dialog', { name: 'Delete Work?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete address book' }));
    await waitFor(() => expect(server.all('AddressBook').map((book) => book.name)).toEqual(['Home']));
  });

  it('acts on ticked contacts: email them, and delete them with undo', async () => {
    const server = await show();
    await screen.findByText('Priya Nair');
    const rows = within(screen.getByRole('listbox', { name: 'Contacts' })).getAllByRole('option');
    for (const row of rows.slice(0, 2)) fireEvent.click(row.querySelector('.kit-row-check') as Element);
    const bar = await screen.findByRole('toolbar', { name: 'Selected contacts' });
    expect(within(bar).getByText('2 selected')).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: 'Email' }));
    expect(nav.urls.at(-1)).toBe('/mail?compose=1&to=ben%40harbour.example');
    fireEvent.click(within(bar).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(rowNames()).toEqual(['Priya Nair']));
    undoLastToast();
    await waitFor(() => expect(rowNames()).toEqual(['Ben Brooks', 'Cleo Chen', 'Priya Nair']));
    expect(server.all('ContactCard')).toHaveLength(4);
  });

  it('renames a category on every card, and deletes it with undo', async () => {
    const server = await show();
    await loaded();
    await chooseFromMenu('More for Clients', 'Rename…');
    const prompt = await screen.findByRole('dialog', { name: 'Rename category' });
    fireEvent.input(within(prompt).getByRole('textbox', { name: 'Category' }), { target: { value: 'Customers' } });
    fireEvent.click(within(prompt).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(server.get('ContactCard', 'c1')?.keywords).toEqual({ Customers: true }));

    await within(aside()).findByRole('button', { name: /^Customers/ });
    await chooseFromMenu('More for Customers', 'Delete category');
    await waitFor(() => expect(server.get('ContactCard', 'c1')?.keywords ?? {}).toEqual({}));
    undoLastToast();
    await waitFor(() => expect(server.get('ContactCard', 'c1')?.keywords).toEqual({ Customers: true }));
  });

  it('finds duplicates and merges them, with undo', async () => {
    const server = await show({}, (fake) => fake.put('ContactCard', [card('c4', 'Priya', 'Nair', { emails: { e1: { address: 'PRIYA@client.example' } }, notes: { n1: { note: 'Met in Pune' } } })]));
    await waitFor(() => expect(rowNames()).toEqual(['Ben Brooks', 'Cleo Chen', 'Priya Nair', 'Priya Nair']));
    fireEvent.click(within(aside()).getByRole('button', { name: 'Find duplicates' }));
    const dialog = await screen.findByRole('dialog', { name: 'Duplicate contacts' });
    expect(within(dialog).getByText('1 set of contacts look like the same person.')).toBeTruthy();
    expect(within(dialog).getByRole('group', { name: 'Same email, name. Keep whose name and details first?' })).toBeTruthy();
    expect(within(dialog).getByText('Emails after the merge: 1. Phone numbers: 1.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge these 2' }));
    await waitFor(() => expect(rowNames()).toEqual(['Ben Brooks', 'Cleo Chen', 'Priya Nair']));
    // The merge waits out the undo window before it is sent, so undo just drops it.
    undoLastToast();
    await waitFor(() => expect(rowNames()).toEqual(['Ben Brooks', 'Cleo Chen', 'Priya Nair', 'Priya Nair']));
    const sets = server.requests.flatMap((request) => request.methodCalls).filter(([method]) => method === 'ContactCard/set');
    expect(sets).toEqual([]);
    expect(server.get('ContactCard', 'c4')?.notes).toEqual({ n1: { note: 'Met in Pune' } });
  });

  it('imports a vCard file into the default book, skipping contacts already there', async () => {
    const server = await show();
    await loaded();
    fireEvent.click(within(aside()).getByRole('button', { name: 'Import' }));
    const dialog = await screen.findByRole('dialog', { name: 'Import contacts' });
    const vcf = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Dana Diaz', 'EMAIL:dana@example.com', 'END:VCARD', 'BEGIN:VCARD', 'VERSION:3.0', 'FN:Priya Nair', 'EMAIL:priya@client.example', 'END:VCARD'].join('\r\n');
    const file = new File([vcf], 'people.vcf', { type: 'text/vcard' });
    fireEvent.change(dialog.querySelector('input[type="file"]') as Element, { target: { files: [file] } });
    expect(await within(dialog).findByText('1 new contact')).toBeTruthy();
    expect(within(dialog).getByText('1 already in your contacts, skipped')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(server.all('ContactCard').find((item) => (item.name as { full?: string } | undefined)?.full === 'Dana Diaz')?.addressBookIds).toEqual({ b: true }));
    expect(server.all('ContactCard')).toHaveLength(5);
  });

  it("finds people in Aird's directory and adds one to contacts", async () => {
    const server = await show({}, (fake) => fake.route('GET', '/api/users/search', ({ url }) => ({ users: url.searchParams.get('q') === 'da' ? [{ username: 'dana', display_name: 'Dana Diaz' }] : [] })));
    await screen.findByText('Priya Nair');
    fireEvent.click(within(aside()).getByRole('button', { name: 'Find people in Aird' }));
    const dialog = await screen.findByRole('dialog', { name: 'People in Aird' });
    fireEvent.input(within(dialog).getByRole('searchbox', { name: 'Search people' }), { target: { value: 'da' } });
    expect(await within(dialog).findByText('dana@example.com')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    const editor = await screen.findByRole('dialog', { name: 'New contact' });
    expect(within(editor).getByRole<HTMLInputElement>('textbox', { name: 'First name' }).value).toBe('Dana');
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.all('ContactCard').some((item) => JSON.stringify(item.emails ?? {}).includes('dana@example.com'))).toBe(true));
  });

  it('shows recent mail, upcoming meetings and the local time on a person page', async () => {
    await show({ card: 'c1' }, (fake) => {
      fake.put('Email', [
        { id: 'm1', mailboxIds: { inbox: true }, keywords: {}, subject: 'Design brief', from: [{ name: 'Priya Nair', email: 'priya@client.example' }], to: [{ email: 'ana@example.com' }], receivedAt: '2026-12-01T10:00:00Z' },
      ]);
      fake.put('CalendarEvent', [{ id: 'ev1', title: 'Design review', start: '2027-01-20T10:00:00', timeZone: 'Asia/Kolkata', duration: 'PT1H', participants: { p1: { email: 'priya@client.example' } } }]);
    });
    const page = await screen.findByRole('article', { name: 'Priya Nair' }, { timeout: 4000 });
    const mail = await within(page).findByRole('link', { name: /Design brief/ });
    expect(mail.getAttribute('href')).toBe('/mail?account=a1&email=m1');
    expect((await within(page).findByRole('link', { name: /Design review/ })).getAttribute('href')).toBe('/calendar?account=a1&event=ev1');
    expect(within(page).getByText('Local time')).toBeTruthy();
    expect(within(page).getByText(/Asia\/Kolkata/u)).toBeTruthy();
    fireEvent.click(within(page).getByRole('button', { name: 'Find everything with them: files, chats, bookings' }));
    expect(nav.searches).toEqual(['priya@client.example']);
  });

  it('adds ticked contacts to a group, moves them, and starts a group, an export or a merge from them', async () => {
    const server = await show({}, (fake) => fake.put('AddressBook', [{ ...BOOK, id: 'b2', name: 'Work', isDefault: false }]));
    await loaded();
    await within(aside()).findByRole('button', { name: /^Work/ });
    const tick = () => {
      const rows = within(screen.getByRole('listbox', { name: 'Contacts' })).getAllByRole('option');
      for (const row of rows.slice(0, 2)) if (row.getAttribute('aria-selected') !== 'true') fireEvent.click(row.querySelector('.kit-row-check') as Element);
      return screen.findByRole('toolbar', { name: 'Selected contacts' });
    };
    const more = async (item: string, sub: string) => {
      fireEvent.click(within(await tick()).getByRole('button', { name: 'More for selected contacts' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: item }));
      fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: sub }));
    };

    await more('Groups', 'Book club');
    await waitFor(() => expect(server.get('ContactCard', 'g1')?.members).toEqual({ 'urn:uuid:c2': true, 'urn:uuid:c3': true }));

    await more('Move to', 'Work');
    await waitFor(() => expect([server.get('ContactCard', 'c2')?.addressBookIds, server.get('ContactCard', 'c3')?.addressBookIds]).toEqual([{ b2: true }, { b2: true }]));

    fireEvent.click(within(await tick()).getByRole('button', { name: 'New group' }));
    const group = await screen.findByRole('dialog', { name: 'New group' });
    fireEvent.input(within(group).getByRole('textbox', { name: 'Group name' }), { target: { value: 'Neighbours' } });
    fireEvent.click(within(group).getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(server.all('ContactCard').find((item) => (item.name as { full?: string } | undefined)?.full === 'Neighbours')?.members).toEqual({ 'urn:uuid:c2': true, 'urn:uuid:c3': true }));

    fireEvent.click(within(await tick()).getByRole('button', { name: 'Export' }));
    expect(within(await screen.findByRole('dialog', { name: 'Export contacts' })).getByRole('radio', { name: /^The 2 selected contacts/u })).toHaveProperty('checked', true);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Export contacts' })).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(within(await tick()).getByRole('button', { name: 'More for selected contacts' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Merge…' }));
    const merge = await screen.findByRole('dialog', { name: 'Merge contacts' });
    expect(within(merge).getByRole('radio', { name: /^Ben Brooks/u })).toBeTruthy();
    expect(within(merge).getByRole('radio', { name: /^Cleo Chen/u })).toBeTruthy();
  });

  it('exports the contacts shown or all of them, as vCard or CSV', async () => {
    await show();
    await loaded();
    const files: { name: string; blob: Blob }[] = [];
    let made: Blob | null = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      made = blob as Blob;
      return 'blob:export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function save(this: HTMLAnchorElement) {
      if (made) files.push({ name: this.download, blob: made });
    });

    const exportAs = async (scope: RegExp | null, format: RegExp | null) => {
      fireEvent.click(within(aside()).getByRole('button', { name: 'Export' }));
      const dialog = await screen.findByRole('dialog', { name: 'Export contacts' });
      expect(within(dialog).getByRole('radio', { name: /^The 3 contacts shown/u })).toHaveProperty('checked', true);
      if (scope) fireEvent.click(within(dialog).getByRole('radio', { name: scope }));
      if (format) fireEvent.click(within(dialog).getByRole('radio', { name: format }));
      const before = files.length;
      fireEvent.click(within(dialog).getByRole('button', { name: 'Export' }));
      await waitFor(() => expect(files).toHaveLength(before + 1));
      const file = files.at(-1);
      return { name: file?.name ?? '', text: (await file?.blob.text()) ?? '' };
    };

    const shown = await exportAs(null, null);
    expect(shown.name).toMatch(/\.vcf$/u);
    expect(shown.text.match(/BEGIN:VCARD/gu)).toHaveLength(3);
    expect(shown.text).toContain('FN:Priya Nair');

    const all = await exportAs(/^All 4 contacts/u, null);
    expect(all.text.match(/BEGIN:VCARD/gu)).toHaveLength(4);
    expect(all.text).toContain('FN:Book club');

    const csv = await exportAs(null, /^CSV/u);
    expect(csv.name).toMatch(/\.csv$/u);
    expect(csv.text.trim().split(/\r?\n/u)).toHaveLength(4);
    expect(csv.text).toContain('priya@client.example');
    expect(csv.text).not.toContain('Book club');
  });

  it('adds a photo: it is uploaded and set on the card', async () => {
    // happy-dom cannot decode images: the photo is sent as it is.
    vi.stubGlobal('createImageBitmap', undefined);
    const server = await show({ card: 'c2' });
    const page = await screen.findByRole('article', { name: 'Ben Brooks' }, { timeout: 4000 });
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'ben.png', { type: 'image/png' });
    fireEvent.change(page.querySelector('input[type="file"]') as Element, { target: { files: [file] } });
    const photo = () => Object.values((server.get('ContactCard', 'c2')?.media ?? {}) as Record<string, { blobId?: string; kind?: string }>)[0];
    await waitFor(() => expect(photo()?.blobId).toMatch(/^blob/u));
    expect(photo()?.kind).toBe('photo');
  });
});

describe('contacts section', () => {
  afterEach(() => stopEngine());

  it('declares its route, nav, settings and lazy actions and search', async () => {
    expect(manifest.nav).toEqual({ order: 40, path: '/contacts' });
    expect(manifest.routes.map((route) => route.path)).toEqual(['/contacts']);
    expect(manifest.settings?.map((setting) => setting.key)).toEqual(['contacts.sort', 'contacts.book', 'contacts.trustedBooks']);
    const actions = (await manifest.actions?.()) ?? [];
    expect(actions.map((action) => action.id)).toEqual(expect.arrayContaining(['contacts.new', 'contacts.edit', 'contacts.email', 'contacts.delete', 'contacts.openPerson', 'contacts.trust']));
    const ctx: ActionContext = { selection: [{ kind: 'person', id: 'ann@example.com', title: 'Ann' }], section: 'mail', route: '/mail' };
    expect(actions.filter((action) => action.when(ctx)).map((action) => action.id)).toEqual(['contacts.openPerson', 'contacts.trust']);
    expect(await manifest.search?.()).toMatchObject({ id: 'contacts', section: 'contacts' });
  });

  it('trusts a sender by adding them to a Trusted senders book made on first use', async () => {
    const server = seed();
    startTestEngine({ server });
    const actions = (await manifest.actions?.()) ?? [];
    const trust = actions.find((action) => action.id === 'contacts.trust');
    const result = await trust?.run({ selection: [{ kind: 'person', id: 'new@sender.example', title: 'New Sender' }], section: 'mail', route: '/mail' });
    expect(result?.message).toBe('Trusted 1 sender');
    const book = server.all('AddressBook').find((item) => item.name === 'Trusted senders');
    expect(book).toBeDefined();
    const added = server.all('ContactCard').find((item) => JSON.stringify(item.emails ?? {}).includes('new@sender.example'));
    expect(added?.addressBookIds).toEqual({ [String(book?.id)]: true });
    await result?.undo?.();
    expect(server.all('ContactCard').some((item) => JSON.stringify(item.emails ?? {}).includes('new@sender.example'))).toBe(false);
  });
});
