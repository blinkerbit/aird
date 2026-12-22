// References in mail as it goes out: chips and tokens become links (pills in
// the HTML part, "Title (kind) <link>" in the plain one), mentions become
// Outlook-style "@Name" mailto: links and the X-Aird-Mentions header (To and
// Cc only), and nothing is used or shared until the mail is sent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefOption, ResolvedRef } from '@contracts/refs';
import { fakeListKind, setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import type { FullKindDef } from '@lib/refs/registry';
import { PILL_STYLE } from '@lib/refs/mail';
import { t } from '@shell';
import { assembleBody, type BodyInput } from './body';
import type { MailEditor } from './editor';
import { emailObject, mentionedInTo, MENTIONS_HEADER, type Draft } from './model';
import { addressFor, afterSend, airdPeople, chipFor, linkChipsInHtml, linkTokensInText, publicFiles, sendLookup } from './refs';
import type { ChipAttrs } from './ref-node';

const confirm = vi.fn<(options: unknown) => Promise<boolean>>();
vi.mock('@kit/dialog', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), confirmDialog: (options: unknown) => confirm(options) }));
const shareFile = vi.fn<(path: string, file: unknown, options: unknown) => Promise<{ url: string }>>();
vi.mock('./large', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), shareFile: (path: string, file: unknown, options: unknown) => shareFile(path, file, options) }));

const ORIGIN = 'https://aird.example';
const ok = (kind: ResolvedRef['kind'], name: string, title: string, more: Partial<ResolvedRef> = {}): ResolvedRef => ({ kind, name, state: 'ok', canOpen: true, title, ...more });
const chip = (fields: Partial<ChipAttrs> & Pick<ChipAttrs, 'kind' | 'name'>): ChipAttrs => ({ title: '', email: '', target: '', ...fields });
const span = (attrs: ChipAttrs, label: string) => {
  const email = attrs.email ? ' data-email="' + attrs.email + '"' : '';
  const target = attrs.target ? ' data-target="' + attrs.target + '"' : '';
  return `<span data-aird-ref="${attrs.kind}:${attrs.name}" data-title="${attrs.title}"${email}${target} class="aird-chip">${label}</span>`;
};

describe('the chips a pick makes', () => {
  it('gives people an address: the one they came with, else their mailbox here', () => {
    expect(addressFor({ kind: 'person', id: 'ravi', title: 'Ravi', avatar: { username: 'ravi', email: 'Ravi.K@corp.example' } }, 'aird.example')).toBe('Ravi.K@corp.example');
    expect(addressFor({ kind: 'person', id: 'Ravi', title: 'Ravi' }, 'aird.example')).toBe('ravi@aird.example');
    expect(addressFor({ kind: 'person', id: 'ravi', title: 'Ravi' }, '')).toBe('');
    expect(addressFor({ kind: 'person', id: 'not a name', title: 'X' }, 'aird.example')).toBe('');
    expect(addressFor({ kind: 'contact', id: 'c1', accountId: 'a', title: 'Mo', avatar: { name: 'Mo', email: 'mo@else.example' } }, 'aird.example')).toBe('mo@else.example');
  });

  it('keeps a file chip its path (for the "anyone with the link" question) and others none', () => {
    expect(chipFor({ kind: 'file', id: 'Docs/plan.pdf', title: 'plan.pdf' }, 'plan-ab12', 'aird.example')).toEqual({ kind: 'file', name: 'plan-ab12', title: 'plan.pdf', email: '', target: 'Docs/plan.pdf' });
    expect(chipFor({ kind: 'list', id: 'l1', title: 'Groceries' }, 'groceries', 'aird.example')).toEqual({ kind: 'list', name: 'groceries', title: 'Groceries', email: '', target: '' });
    expect(chipFor({ kind: 'person', id: 'ravi', title: 'Ravi' }, 'ravi', 'aird.example').email).toBe('ravi@aird.example');
  });
});

describe('the HTML part as sent', () => {
  it('makes each chip a pill link to its /r/ page, with the title the server gives', () => {
    const groceries = chip({ kind: 'list', name: 'groceries', title: 'Groceries' });
    const html = linkChipsInHtml(`<p>See ${span(groceries, '$$ Groceries')} please</p>`, new Map([['list:groceries', ok('list', 'groceries', 'Weekly groceries')]]), new Map(), ORIGIN);
    expect(html).toBe(`<p>See <a href="${ORIGIN}/r/list/groceries" style="${PILL_STYLE}">$$ Weekly groceries</a> please</p>`);
  });

  it('writes a mention as an Outlook-style "@Name" mailto: link', () => {
    const ravi = chip({ kind: 'person', name: 'ravi', title: 'Ravi Kumar', email: 'ravi@aird.example' });
    const html = linkChipsInHtml(`<p>Hi ${span(ravi, '@Ravi Kumar')}</p>`, new Map(), new Map(), ORIGIN);
    expect(html).toBe(`<p>Hi <a href="mailto:ravi@aird.example" style="${PILL_STYLE}">@Ravi Kumar</a></p>`);
  });

  it('leaves something deleted as plain text, and keeps a chip its own title when the server has none', () => {
    const gone = chip({ kind: 'poll', name: 'lunch', title: 'Lunch?' });
    const unnamed = chip({ kind: 'list', name: 'trip', title: 'Trip' });
    const found = new Map<string, ResolvedRef>([
      ['poll:lunch', { kind: 'poll', name: 'lunch', state: 'gone', canOpen: false, title: '' }],
      ['list:trip', { kind: 'list', name: 'trip', state: 'hidden', canOpen: false, title: '' }],
    ]);
    const lookup = sendLookup(found, [gone, unnamed]);
    const html = linkChipsInHtml(`<p>${span(gone, '%% Lunch?')} ${span(unnamed, '$$ Trip')}</p>`, lookup, new Map(), ORIGIN);
    expect(html).toBe(`<p>%% Lunch? <a href="${ORIGIN}/r/list/trip" style="${PILL_STYLE}">$$ Trip</a></p>`);
  });

  it('links tokens typed as text too, but not inside links or code', () => {
    const html = linkChipsInHtml('<p>Try $$groceries or <code>$$groceries</code> or <a href="https://x.example">$$groceries</a></p>', new Map([['list:groceries', ok('list', 'groceries', 'Groceries')]]), new Map(), ORIGIN);
    expect(html).toBe(`<p>Try <a href="${ORIGIN}/r/list/groceries" style="${PILL_STYLE}">$$ Groceries</a> or <code>$$groceries</code> or <a href="https://x.example">$$groceries</a></p>`);
  });

  it('adds the public link next to a file opened to anyone', () => {
    const plan = chip({ kind: 'file', name: 'plan-ab12', title: 'plan.pdf', target: 'Docs/plan.pdf' });
    const html = linkChipsInHtml(`<p>${span(plan, '~/ plan.pdf')}</p>`, new Map([['file:plan-ab12', ok('file', 'plan-ab12', 'plan.pdf')]]), new Map([['file:plan-ab12', 'https://aird.example/s/xyz']]), ORIGIN);
    expect(html).toBe(`<p><a href="${ORIGIN}/r/file/plan-ab12" style="${PILL_STYLE}">~/ plan.pdf</a> (<a href="https://aird.example/s/xyz">${t('mail.refs.publicLink')}</a>)</p>`);
  });
});

describe('the plain part as sent', () => {
  it('writes each reference out as text and a link, and mentions with their address', () => {
    const lookup = new Map([['list:groceries', ok('list', 'groceries', 'Groceries')]]);
    const mentions = new Map([['person:ravi', { title: 'Ravi', email: 'ravi@aird.example' }]]);
    expect(linkTokensInText('Hi @ravi, see $$groceries.', lookup, mentions, new Map(), ORIGIN)).toBe(`Hi @Ravi <ravi@aird.example>, see Groceries (${t('core.refs.word.list')}) <${ORIGIN}/r/list/groceries>.`);
  });

  it('adds the public link of a file opened to anyone', () => {
    const text = linkTokensInText('~/plan-ab12', new Map([['file:plan-ab12', ok('file', 'plan-ab12', 'plan.pdf')]]), new Map(), new Map([['file:plan-ab12', 'https://aird.example/s/xyz']]), ORIGIN);
    expect(text).toBe(`plan.pdf (${t('core.refs.word.file')}) <${ORIGIN}/r/file/plan-ab12> (${t('mail.refs.publicLink')}: https://aird.example/s/xyz)`);
  });
});

describe('the body assembled at send', () => {
  const editor = (html: string, text: string): MailEditor => ({ getHTML: () => html, getText: () => text }) as unknown as MailEditor;
  const input = (fields: Partial<BodyInput>): BodyInput => ({
    plain: false,
    text: '',
    editor: editor('<p>$$groceries</p>', '$$groceries'),
    signature: { html: '<p>$$sig</p>', text: '$$sig' },
    quote: { html: '<blockquote><p>$$old</p></blockquote>', text: '> $$old' },
    footer: false,
    fields: { name: 'Ana', first_name: 'Ana', email: 'ana@aird.example', date: 'today' },
    images: new Map(),
    ...fields,
  });

  it('links only what was written: the signature and the quote stay as they are', () => {
    const refs = { html: (own: string) => own.replace('$$groceries', () => '<a href="/r/list/groceries">$$ Groceries</a>'), text: (own: string) => own.replace('$$groceries', () => 'Groceries <link>') };
    const body = assembleBody(input({ refs }));
    expect(body.html).toContain('<a href="/r/list/groceries">$$ Groceries</a>');
    expect(body.html).toContain('$$sig');
    expect(body.html).toContain('$$old');
    expect(body.text).toMatch(/^Groceries <link>/);
    expect(body.text).toContain('$$sig');
    // A draft (no refs) keeps the chips' tokens as written.
    expect(assembleBody(input({})).text).toMatch(/^\$\$groceries/);
    // Plain text too.
    expect(assembleBody(input({ plain: true, text: 'see $$groceries', refs })).text).toMatch(/^see Groceries <link>/);
  });
});

describe('the mentions header', () => {
  const draft = (fields: Partial<Draft>): Draft => ({
    from: { email: 'ana@aird.example' },
    sender: null,
    to: [],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: 'Plan',
    html: null,
    text: 'hi',
    attachments: [],
    inReplyTo: [],
    references: [],
    receipt: false,
    priority: 'normal',
    ...fields,
  });

  it('names the people mentioned who are still in To or Cc, never Bcc', () => {
    expect(mentionedInTo(['Ravi@aird.example', 'mo@else.example', 'hid@aird.example', 'ravi@aird.example'], [{ email: 'ravi@aird.example' }], [{ email: 'MO@else.example' }])).toEqual(['Ravi@aird.example', 'mo@else.example']);
    const object = emailObject(draft({ to: [{ email: 'ravi@aird.example' }], bcc: [{ email: 'hid@aird.example' }], mentions: ['ravi@aird.example', 'hid@aird.example'] }), 'drafts', {});
    expect(object[MENTIONS_HEADER]).toEqual([{ name: null, email: 'ravi@aird.example' }]);
  });

  it('is left out when nobody mentioned is on the mail (and for drafts, which carry no mentions)', () => {
    expect(emailObject(draft({ to: [{ email: 'x@aird.example' }], mentions: ['gone@aird.example'] }), 'drafts', {})).not.toHaveProperty(MENTIONS_HEADER);
    expect(emailObject(draft({ to: [{ email: 'x@aird.example' }] }), 'drafts', {})).not.toHaveProperty(MENTIONS_HEADER);
  });
});

describe('once sent', () => {
  let refs: FakeRefs;
  const share = vi.fn<(option: RefOption, people: readonly string[]) => Promise<void>>(() => Promise.resolve());
  const needsAccess = vi.fn<(option: RefOption, people: readonly string[]) => Promise<readonly string[]>>((_, people) => Promise.resolve(people.filter((name) => name !== 'mo')));
  const eventKind: FullKindDef = { ...fakeListKind(), kind: 'event', label: 'core.refs.kind.event', snapshot: (option) => Promise.resolve({ title: option.title }), shareFiles: () => Promise.resolve([{ index: 0, data: 'AA==' }]) };

  beforeEach(() => {
    refs = setupFakeRefs({ kinds: [fakeListKind([], { share, needsAccess }), eventKind], items: [ok('person', 'ravi', 'Ravi', { entity: { kind: 'person', id: 'ravi' } as never }), { kind: 'person', name: 'nobody', state: 'hidden', canOpen: false, title: '' }] });
    share.mockClear();
    needsAccess.mockClear();
  });
  afterEach(() => refs.cleanup());

  const posts = (url: string) => refs.calls.filter((call) => call.method === 'post' && call.url === url).map((call) => call.body);

  it('records where the references are used (the recipients on Aird the audience), then the shares said yes to', async () => {
    const list: RefOption = { kind: 'list', id: 'l1', title: 'Groceries', name: 'groceries' };
    const event: RefOption = { kind: 'event', id: 'e1', title: 'Offsite', name: 'offsite-ab12', personal: true };
    const undo = await afterSend('acc1', 'M9', 'Plan', [{ kind: 'list', name: 'groceries' }, { kind: 'event', name: 'offsite-ab12' }], ['ravi', 'mo'], [
      { question: 'access', option: list, token: { kind: 'list', name: 'groceries' }, people: ['ravi'], yes: true },
      { question: 'share', option: event, token: { kind: 'event', name: 'offsite-ab12' }, people: ['ravi'], yes: true },
    ]);
    const uses = posts('/api/refs/uses');
    expect(uses).toEqual([{ place: { kind: 'mail.email', id: 'acc1/M9', title: 'Plan' }, tokens: [{ kind: 'list', name: 'groceries' }, { kind: 'event', name: 'offsite-ab12' }], audience: ['ravi', 'mo'] }]);
    // Access goes to those of the people now on the mail who lack it.
    expect(needsAccess).toHaveBeenCalledWith(list, ['ravi', 'mo']);
    expect(share).toHaveBeenCalledWith(list, ['ravi']);
    // The copy is made for the mail, after the uses (the server checks the item is used there).
    const order = refs.calls.filter((call) => call.method === 'post').map((call) => call.url);
    expect(order.indexOf('/api/refs/uses')).toBeLessThan(order.indexOf('/api/refs/shares'));
    expect(posts('/api/refs/shares')).toEqual([{ kind: 'event', name: 'offsite-ab12', place: { kind: 'mail.email', id: 'acc1/M9' }, snapshot: { title: 'Offsite' }, files: [{ index: 0, data: 'AA==' }] }]);
    // Undo send takes the uses back (and with them the copies).
    await undo();
    expect(posts('/api/refs/uses').at(-1)).toEqual({ place: { kind: 'mail.email', id: 'acc1/M9', title: 'Plan' }, tokens: [], audience: ['ravi', 'mo'] });
  });

  it('does nothing for a mail without references', async () => {
    const undo = await afterSend('acc1', 'M9', 'Plan', [], ['ravi'], []);
    await undo();
    expect(refs.calls).toEqual([]);
  });

  it('finds which recipients are people on Aird: our own domain, a person the server knows', async () => {
    const known = await airdPeople(['Ravi@aird.example', 'nobody@aird.example', 'mo@else.example', 'weird+tag@aird.example'], new Set(['aird.example']), new Map());
    expect(Object.fromEntries(known)).toEqual({ 'ravi@aird.example': 'ravi', 'nobody@aird.example': null, 'mo@else.example': null, 'weird+tag@aird.example': null });
    // Asked once: known addresses aren't asked again.
    const asked = posts('/api/refs/resolve').length;
    await airdPeople(['ravi@aird.example'], new Set(['aird.example']), known);
    expect(posts('/api/refs/resolve')).toHaveLength(asked);
  });
});

describe('files for people outside Aird', () => {
  beforeEach(() => {
    confirm.mockReset();
    shareFile.mockReset();
  });
  const plan = chip({ kind: 'file', name: 'plan-ab12', title: 'plan.pdf', target: 'Docs/plan.pdf' });

  it('asks once, and makes a public link for each file when the answer is yes', async () => {
    confirm.mockResolvedValue(true);
    shareFile.mockResolvedValue({ url: 'https://aird.example/s/xyz' });
    const links = await publicFiles([plan], [{ email: 'ravi@aird.example' }, { email: 'mo@else.example' }], new Set(['aird.example']), new Map([['ravi@aird.example', 'ravi']]));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(shareFile).toHaveBeenCalledWith('Docs/plan.pdf', { name: 'plan.pdf', size: 0 }, { days: 30, code: false });
    expect(Object.fromEntries(links)).toEqual({ 'file:plan-ab12': 'https://aird.example/s/xyz' });
  });

  it("doesn't ask when everyone is on Aird, or when there are no files; no is no link", async () => {
    expect((await publicFiles([plan], [{ email: 'ravi@aird.example' }], new Set(['aird.example']), new Map([['ravi@aird.example', 'ravi']]))).size).toBe(0);
    expect((await publicFiles([chip({ kind: 'list', name: 'g' })], [{ email: 'mo@else.example' }], new Set(['aird.example']), new Map())).size).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockResolvedValue(false);
    expect((await publicFiles([plan], [{ email: 'mo@else.example' }], new Set(['aird.example']), new Map())).size).toBe(0);
    expect(shareFile).not.toHaveBeenCalled();
  });
});
