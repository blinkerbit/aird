// Settings → Rules against the in-memory JMAP server: a rule from a search
// (?new=), the ready-made rules that ask for what they need or make the folder
// they file into, and bringing another app's filters over.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import type { FakeJmap } from '@engine/testing';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { startTestEngine } from '@engine/testing';
import { StalwartJmap } from '../data/stalwart.testing';
import { DialogHost } from '@kit/dialog';
import { toasts } from '@kit/toast';
import { loadSession } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import { rulesByAccount } from '../data/rules';
import type { Mailbox } from '../data/types';
import manifest from '../manifest';
import { EMPTY_ACTIONS, EMPTY_CONDITIONS, type MailRule, type RuleConditions } from '../query/rules';
import { rulesFile, rulesFromFile, templates } from './pages/rules';
import { actionsOf, draftOf, NOT_JUNK } from './RuleEditor';

// The other app's filters, as the page reads them (the fake server's downloads
// don't come back as text in happy-dom).
const SCRIPT = 'require "fileinto";\nif header :contains "subject" "invoice" { fileinto "Work"; }\n';
vi.mock('../data/rules', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), scriptText: () => Promise.resolve(SCRIPT) }));

const RIGHTS = { mayReadItems: true, mayAddItems: true, mayRemoveItems: true, maySetSeen: true, maySetKeywords: true, mayCreateChild: true, mayRename: true, mayDelete: true, maySubmit: true };
const folder = (id: string, name: string, role: string | null) => ({ id, name, role, parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, isSubscribed: true, myRights: RIGHTS });

function server(): FakeJmap {
  const fake = new StalwartJmap();
  fake.put('Mailbox', [folder('inbox', 'Inbox', 'inbox'), folder('junk', 'Junk', 'junk'), folder('trash', 'Trash', 'trash'), folder('work', 'Work', null)]);
  return fake;
}

/** The Rules page, with the shell's host for the kit's own dialogs (prompts). */
async function rulesPage(query: Readonly<Record<string, string>> = {}) {
  const route = manifest.routes.find((entry) => entry.path === '/mail/settings/:page?');
  if (!route) throw new Error('no settings route');
  const Screen = (await route.load()).default;
  render(
    <>
      <Screen params={{ page: 'rules' }} query={query} />
      <DialogHost />
    </>,
  );
}

const messages = () => toasts.value.map((item) => item.message);
const template = (id: string) => {
  const found = templates().find((item) => item.id === id);
  if (!found) throw new Error(`no template ${id}`);
  return found;
};

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  toasts.value = [];
  rulesByAccount.value = new Map();
});

afterEach(() => {
  stopEngine();
  vi.restoreAllMocks();
});

const SUBJECT_INVOICE: RuleConditions = { matchAll: { 0: { '@type': 'Subject', operator: 'contains', values: { invoice: true } } }, matchAny: {}, matchNone: {} };

describe('Rules page', () => {
  // First: under the test renderer's act(), a dialog closed by unmounting keeps
  // the page's popover layer until a later render, so menus opened in a later
  // test would land inside it. (In the browser it hands the layer back at once.)
  it('lists the rules in order; the switch turns one off, and Duplicate saves a copy at the end', { timeout: 20_000 }, async () => {
    const fake = server();
    fake.put('x:MailRule', [
      { id: 'r2', name: 'Newsletters', isEnabled: true, position: 1, conditions: EMPTY_CONDITIONS, actions: { ...EMPTY_ACTIONS, addKeywords: { $seen: true } } },
      { id: 'r1', name: 'Invoices', isEnabled: true, position: 0, conditions: SUBJECT_INVOICE, actions: { ...EMPTY_ACTIONS, moveTo: { work: true } } },
    ]);
    startTestEngine({ server: fake });
    await rulesPage();
    await screen.findByRole('switch', { name: 'Invoices on' }, { timeout: 10_000 });
    const second = screen.getByRole('switch', { name: 'Newsletters on' });
    expect(screen.getByRole('switch', { name: 'Invoices on' }).compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Invoices on' }));
    await waitFor(() => expect(fake.get('x:MailRule', 'r1')?.isEnabled).toBe(false), { timeout: 10_000 });
    fireEvent.click(screen.getByRole('button', { name: 'More for Invoices' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Duplicate/ }));
    const editor = await screen.findByRole('dialog', { name: 'New rule' });
    expect(within(editor).getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Copy of Invoices');
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(editor.isConnected).toBe(false), { timeout: 10_000 });
    expect(fake.all('x:MailRule')).toHaveLength(3);
    expect(fake.all('x:MailRule').find((rule) => rule.name === 'Copy of Invoices')).toMatchObject({ position: 2, conditions: SUBJECT_INVOICE, actions: { moveTo: { work: true } } });
  });

  it('opens a new rule with the search as its conditions (?new=)', { timeout: 20_000 }, async () => {
    startTestEngine({ server: server() });
    await rulesPage({ new: 'from:ana@example.com subject:invoice' });
    const dialog = await screen.findByRole('dialog', { name: 'New rule' }, { timeout: 10_000 });
    expect(within(dialog).getByRole<HTMLInputElement>('combobox', { name: 'Conditions' }).value).toBe('from:ana@example.com subject:invoice');
    expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('from:ana@example.com subject:invoice');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  it('starts a rule filing mail into the folder whose menu asked for it (?moveTo=)', { timeout: 20_000 }, async () => {
    const fake = server();
    startTestEngine({ server: fake });
    await rulesPage({ moveTo: `${fake.accountId}:work` });
    const dialog = await screen.findByRole('dialog', { name: 'New rule' }, { timeout: 10_000 });
    await waitFor(() => expect(within(dialog).getByRole<HTMLSelectElement>('combobox', { name: 'Move to' }).value).toBe('work'));
    expect(within(dialog).getByRole<HTMLInputElement>('combobox', { name: 'Conditions' }).value).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  it("says why it can't start one for a folder outside your own mailbox (?moveTo=)", { timeout: 20_000 }, async () => {
    startTestEngine({ server: server() });
    await rulesPage({ moveTo: 'team1:inbox' });
    await waitFor(() => expect(messages()).toContain('Rules can only file mail into folders of your own mailbox.'), { timeout: 10_000 });
    expect(screen.queryByRole('dialog', { name: 'New rule' })).toBeNull();
  });

  it('offers rules like a message: its sender, their domain, the mailing list or the subject (?like=)', { timeout: 20_000 }, async () => {
    const fake = server();
    fake.put('Email', [{ id: 'e1', threadId: 't1', mailboxIds: { inbox: true }, keywords: {}, from: [{ name: 'Deals Team', email: 'news@shop.example' }], subject: 'Weekly deals', 'header:List-Id:asText': 'Shop deals <deals.shop.example>', receivedAt: '2026-12-01T10:00:00Z' }]);
    startTestEngine({ server: fake });
    await rulesPage({ like: `${fake.accountId}:e1` });
    const dialog = await screen.findByRole('dialog', { name: 'New rule' }, { timeout: 10_000 });
    const conditions = () => within(dialog).getByRole<HTMLInputElement>('combobox', { name: 'Conditions' }).value;
    const name = () => within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value;
    expect(conditions()).toBe('from:news@shop.example');
    expect(name()).toBe('Mail from Deals Team');
    const chips = within(within(dialog).getByRole('group', { name: 'Suggestions' })).getAllByRole('button');
    expect(chips.map((chip) => chip.textContent)).toEqual(['From Deals Team', 'From anyone at shop.example', 'Mailing list deals.shop.example', 'Subject “Weekly deals”']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mailing list deals.shop.example' }));
    expect(conditions()).toBe('list:"deals.shop.example"');
    expect(name()).toBe('List: deals.shop.example');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  // Four steps that each may wait up to 10 s on a loaded machine.
  it("brings another app's filters over, and says when they still run instead", { timeout: 40_000 }, async () => {
    const fake = server();
    fake.put('SieveScript', [{ id: 's1', name: 'bulwark', blobId: 'b1', isActive: true }]);
    startTestEngine({ server: fake });
    await rulesPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Bring them over' }, { timeout: 10_000 }));
    const preview = await screen.findByRole('dialog', { name: 'Bring rules over' }, { timeout: 10_000 });
    // The preview reads the other app's script before it offers the button.
    fireEvent.click(await within(preview).findByRole('button', { name: 'Add 1 rule' }, { timeout: 10_000 }));
    // The fake server, unlike Stalwart, leaves the other script on: the page says so rather than claiming it switched.
    await waitFor(() => expect(messages()).toContain("Added 1 rule, but the other app's filters (bulwark) still run instead, so it won't run yet. Switch those filters off in that app."), { timeout: 10_000 });
    expect(fake.all('x:MailRule')).toHaveLength(1);
    expect(fake.all('x:MailRule')[0]).toMatchObject({ actions: { moveTo: { work: true } } });
  });
});

describe('Ready-made rules', () => {
  it("asks for the accountant's address, and won't take one that isn't", { timeout: 20_000 }, async () => {
    render(<DialogHost />);
    const started = template('accountant').start({ account: 'a1', set: undefined, position: 3 });
    const ask = await screen.findByRole('dialog', { name: 'Forward invoices to my accountant' });
    const field = within(ask).getByRole('textbox', { name: "Your accountant's email address" });
    fireEvent.input(field, { target: { value: 'not an address' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Next' }));
    expect(await within(ask).findByText("That isn't an email address.")).toBeTruthy();
    fireEvent.input(field, { target: { value: ' books@accounts.example ' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Next' }));
    const rule = (await started)?.rule;
    expect(rule).toMatchObject({ name: 'Forward invoices to my accountant', position: 3, actions: { redirect: { addresses: { 'books@accounts.example': true }, keepCopy: true } } });
    expect(Object.values(rule?.conditions.matchAll ?? {}).map((condition) => condition['@type'])).toEqual(['Subject', 'HasAttachment']);
  });

  it('makes the Read later folder the newsletter rule files into, and can take it back', { timeout: 20_000 }, async () => {
    const fake = server();
    startTestEngine({ server: fake });
    await loadSession();
    const started = await template('newsletters').start({ account: fake.accountId, set: undefined, position: 0 });
    const made = fake.all('Mailbox').find((box) => box.name === 'Read later');
    expect(made).toBeTruthy();
    expect(started?.rule.actions.moveTo).toEqual({ [String(made?.id)]: true });
    started?.undo?.();
    await waitFor(() => expect(fake.all('Mailbox').some((box) => box.name === 'Read later')).toBe(false), { timeout: 10_000 });
  });

  it("holds a kid's mail from anyone not on the list", { timeout: 20_000 }, async () => {
    const fake = server();
    startTestEngine({ server: fake });
    await loadSession();
    render(<DialogHost />);
    const started = template('kids').start({ account: fake.accountId, set: undefined, position: 0 });
    const ask = await screen.findByRole('dialog', { name: "Kids' safe mode" });
    fireEvent.input(within(ask).getByRole('textbox', { name: 'Addresses or domains' }), { target: { value: 'grandma@example.com, @school.example' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Next' }));
    const rule = (await started)?.rule;
    const held = fake.all('Mailbox').find((box) => box.name === 'Held for a parent');
    expect(rule?.conditions.matchNone).toEqual({
      0: { '@type': 'From', operator: 'is', values: { 'grandma@example.com': true } },
      1: { '@type': 'From', operator: 'domain', values: { 'school.example': true } },
    });
    expect(rule?.actions).toMatchObject({ moveTo: { [String(held?.id)]: true }, stopProcessing: true });
  });
});

describe('Rule files', () => {
  const RIGHTS = { mayReadItems: true, mayAddItems: true, mayRemoveItems: true, maySetSeen: true, maySetKeywords: true, mayCreateChild: true, mayRename: true, mayDelete: true, maySubmit: true };
  const box = (id: string, name: string, parentId: string | null = null): Mailbox => ({ id, name, parentId, role: null, sortOrder: 0, myRights: RIGHTS });
  const setOf = (account: string, list: readonly Mailbox[]): MailboxSet => ({ account, list, byId: new Map(list.map((item) => [item.id, item])), byRole: new Map(), tree: [], status: 'ready', stale: false, refresh: () => undefined });
  const rule = (id: string, name: string, moveTo: string, copyTo?: string): MailRule => ({ id, name, isEnabled: id !== 'r2', position: 0, conditions: SUBJECT_INVOICE, actions: { ...EMPTY_ACTIONS, moveTo: { [moveTo]: true }, copyTo: copyTo ? { [copyTo]: true } : {} } });

  it('carry each folder by its path, and land in the folders of the same name in another account', () => {
    const here = setOf('a1', [box('w', 'Work'), box('w-a', 'Alpha', 'w'), box('old', 'Old')]);
    const file = rulesFile([rule('r1', 'Alpha mail', 'w-a', 'old'), rule('r2', 'Work mail', 'w')], here);
    expect(file.rules.map((item) => item.folders)).toEqual([{ 'w-a': 'Work / Alpha', old: 'Old' }, { w: 'Work' }]);
    const there = setOf('a2', [box('x', 'work'), box('x-a', 'ALPHA', 'x')]);
    const { rules, missing } = rulesFromFile(JSON.stringify(file), there, 5);
    expect(rules.map((item) => [item.name, item.position, item.isEnabled, item.actions.moveTo, item.actions.copyTo])).toEqual([
      ['Alpha mail', 5, true, { 'x-a': true }, {}],
      ['Work mail', 6, false, { x: true }, {}],
    ]);
    expect(missing).toEqual(['Old']);
  });

  it("refuse a file that isn't a rules export, and leave out entries that aren't rules", () => {
    expect(() => rulesFromFile('{"kind":"something else","rules":[]}', undefined, 0)).toThrow('format');
    expect(() => rulesFromFile('not json', undefined, 0)).toThrow();
    const file = { kind: 'aird.mail.rules', version: 1, rules: [{ name: 'Fine', conditions: SUBJECT_INVOICE, actions: { stopProcessing: true } }, { name: 'No actions', conditions: {} }, 'text', null] };
    const { rules } = rulesFromFile(JSON.stringify(file), undefined, 0);
    expect(rules.map((item) => item.name)).toEqual(['Fine']);
    expect(rules[0]?.actions).toEqual({ ...EMPTY_ACTIONS, stopProcessing: true });
  });
});

describe('Keep out of Junk', () => {
  const roles = { trash: 'trash', inbox: 'inbox' };

  it('marks the message not spam and keeps it in the Inbox, and reads back the same way', () => {
    const base = draftOf(EMPTY_ACTIONS, roles);
    const actions = actionsOf({ ...base, notJunk: true }, EMPTY_ACTIONS, roles);
    expect(actions.addKeywords).toEqual({ [NOT_JUNK]: true });
    expect(actions.removeKeywords).toEqual({ $junk: true });
    expect(actions.moveTo).toEqual({ inbox: true });
    const again = draftOf(actions, roles);
    expect(again.notJunk).toBe(true);
    expect(again.tags).not.toContain(NOT_JUNK);
    expect(again.moveTo).toBe('');
  });

  it('keeps a folder the rule already files into', () => {
    const base = draftOf(EMPTY_ACTIONS, roles);
    expect(actionsOf({ ...base, notJunk: true, moveTo: 'work' }, EMPTY_ACTIONS, roles).moveTo).toEqual({ work: true });
  });
});
