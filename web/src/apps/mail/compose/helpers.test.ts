import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import type { MailboxSet } from '../data/mailboxes';
import type { Email, Identity } from '../data/types';
import type { Me } from '@contracts/wire.generated';
import type { MailAccount } from '../data/accounts';
import { chooseFrom, composerKeys, fromFor, hasFormatting, knownTags, markOriginals, movedFiles, onBehalfOf, recipientsOf, sendPresets } from './helpers';
import type { Upload } from './prepare';

// The engine as far as marking originals needs it: the changes sent to it.
const fake = vi.hoisted(() => ({ changes: [] as Record<string, unknown>[] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      return { id: `c${fake.changes.length}`, queued: Promise.resolve(), done: Promise.resolve({ created: {} }), undo: () => Promise.resolve() };
    },
  }),
}));

const identity = (id: string, email: string): Identity => ({ id, name: '', email, replyTo: null, bcc: null, textSignature: '', htmlSignature: '', mayDelete: true });
const email = (fields: Partial<Email>): Email => ({ id: 'm1', ...fields });

const set = (boxes: Readonly<Record<string, string>>): MailboxSet =>
  ({ account: 'a1', list: [], byId: new Map(), byRole: new Map(Object.entries(boxes).map(([role, id]) => [role, { id, role }])), tree: [], status: 'ready', stale: false, refresh: () => undefined }) as unknown as MailboxSet;

beforeEach(async () => {
  fake.changes.length = 0;
  await setSetting('mail.mark_read_on_reply', true);
  await setSetting('mail.archive_on_reply', false);
  await setSetting('mail.plus_tags', []);
  await setSetting('mail.send_mode', {});
});

describe('send-later presets', () => {
  // Wednesday 9 December 2026, in UTC.
  const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 9, hour, minute);

  it('offers what is left of today, tomorrow, and Monday morning', () => {
    const presets = sendPresets(at(6), 'UTC');
    expect(presets.map((preset) => preset.id)).toEqual(['thisMorning', 'thisAfternoon', 'thisEvening', 'tomorrowMorning', 'tomorrowAfternoon', 'monday']);
    expect(presets.map((preset) => new Date(preset.at).toISOString())).toEqual([
      '2026-12-09T08:00:00.000Z',
      '2026-12-09T13:00:00.000Z',
      '2026-12-09T18:00:00.000Z',
      '2026-12-10T08:00:00.000Z',
      '2026-12-10T13:00:00.000Z',
      '2026-12-14T08:00:00.000Z',
    ]);
    expect(presets[0]?.label).toBe(t('mail.later.thisMorning'));
  });

  it('leaves out times less than half an hour away, and Monday when it is tomorrow', () => {
    expect(sendPresets(at(7, 45), 'UTC').map((preset) => preset.id)).toEqual(['thisAfternoon', 'thisEvening', 'tomorrowMorning', 'tomorrowAfternoon', 'monday']);
    expect(sendPresets(at(19), 'UTC').map((preset) => preset.id)).toEqual(['tomorrowMorning', 'tomorrowAfternoon', 'monday']);
    // Sunday evening: tomorrow morning is Monday morning.
    expect(sendPresets(Date.UTC(2026, 11, 13, 20), 'UTC').map((preset) => preset.id)).toEqual(['tomorrowMorning', 'tomorrowAfternoon']);
  });
});

describe('who a message is from', () => {
  const ana = identity('i1', 'ana@x.example');
  const team = identity('i2', 'team@x.example');
  const replies = identity('i3', 'replies@x.example');
  const all = [replies, ana, team];

  it('keeps a continued draft’s From, +tag included', () => {
    expect(chooseFrom(all, { fromEmail: 'TEAM@x.example', original: null, mode: 'draft', replyOnly: new Set(), deliveredTo: [] })).toEqual({ identity: team, tag: null });
    expect(chooseFrom(all, { fromEmail: 'ana+news@x.example', original: null, mode: 'draft', replyOnly: new Set(), deliveredTo: [] })).toEqual({ identity: ana, tag: 'news' });
  });

  it('replies from the address the message was sent to, matched on +tags and Delivered-To', () => {
    const toTeam = email({ to: [{ name: 'Team', email: 'team@x.example' }] });
    expect(chooseFrom(all, { fromEmail: null, original: toTeam, mode: 'reply', replyOnly: new Set(), deliveredTo: [] })).toEqual({ identity: team, tag: null });
    const tagged = email({ to: [{ name: null, email: 'ana+shop@x.example' }] });
    expect(chooseFrom(all, { fromEmail: null, original: tagged, mode: 'replyAll', replyOnly: new Set(), deliveredTo: [] })).toEqual({ identity: ana, tag: 'shop' });
    const bcc = email({ to: [{ name: null, email: 'list@lists.example' }] });
    expect(chooseFrom(all, { fromEmail: null, original: bcc, mode: 'forward', replyOnly: new Set(), deliveredTo: ['team@x.example'] })).toEqual({ identity: team, tag: null });
  });

  it('starts new mail from the first address that isn’t kept for replies', () => {
    expect(chooseFrom(all, { fromEmail: null, original: null, mode: 'new', replyOnly: new Set(['i3']), deliveredTo: [] })).toEqual({ identity: ana, tag: null });
    // An address kept for replies still answers mail sent to it.
    const toReplies = email({ to: [{ name: null, email: 'replies@x.example' }] });
    expect(chooseFrom(all, { fromEmail: null, original: toReplies, mode: 'reply', replyOnly: new Set(['i3']), deliveredTo: [] }).identity).toBe(replies);
  });
});

describe('marking what was answered', () => {
  const boxes = set({ inbox: 'inbox', archive: 'archive' });
  const original = email({ id: 'e1', mailboxIds: { inbox: true } });

  it('marks a reply answered and read, and archives it when the setting says so', async () => {
    expect(markOriginals('a1', boxes, 'reply', [original], 'Send', null)).not.toBeNull();
    expect(fake.changes[0]).toMatchObject({ account: 'a1', type: 'Email', update: { e1: { 'keywords/$answered': true, 'keywords/$seen': true } } });
    expect(fake.changes[0]?.update).not.toHaveProperty(['e1', 'mailboxIds/archive']);

    await setSetting('mail.archive_on_reply', true);
    markOriginals('a1', boxes, 'reply', [original], 'Send', null);
    expect(fake.changes[1]).toMatchObject({ update: { e1: { 'mailboxIds/inbox': null, 'mailboxIds/archive': true } } });
  });

  it('marks forwards forwarded, files them where asked, and leaves new mail alone', () => {
    const second = email({ id: 'e2', mailboxIds: { work: true } });
    markOriginals('a1', boxes, 'attach', [original, second], 'Send', 'clients');
    expect(fake.changes[0]?.update).toEqual({
      e1: { 'keywords/$forwarded': true, 'mailboxIds/clients': true, 'mailboxIds/inbox': null },
      e2: { 'keywords/$forwarded': true, 'mailboxIds/clients': true },
    });
    expect(markOriginals('a1', boxes, 'new', [original], 'Send', null)).toBeNull();
    expect(markOriginals('a1', boxes, 'reply', [], 'Send', null)).toBeNull();
    expect(fake.changes).toHaveLength(1);
  });
});

describe('moving files to another account', () => {
  it('takes the copied blobs, and marks a file that didn’t copy', () => {
    const uploads: Upload[] = [
      { key: 'k1', name: 'a.pdf', type: 'application/pdf', size: 10, blobId: 'b1', progress: 1, error: null },
      { key: 'k2', name: 'b.pdf', type: 'application/pdf', size: 10, blobId: 'b2', progress: 1, error: null },
      { key: 'k3', name: 'c.pdf', type: 'application/pdf', size: 10, blobId: null, progress: 0.5, error: null },
    ];
    const images = new Map([
      ['blob:1', { blobId: 'b3', cid: 'c3', type: 'image/png', name: 'p.png', size: 5 }],
      ['blob:2', { blobId: 'b4', cid: 'c4', type: 'image/png', name: 'q.png', size: 5 }],
    ]);
    const moved = movedFiles(uploads, images, new Map([['b1', 'n1'], ['b3', 'n3']]));
    expect(moved.uploads.map((item) => [item.name, item.blobId, item.error])).toEqual([
      ['a.pdf', 'n1', null],
      ['b.pdf', null, t('mail.compose.copyFailed')],
      ['c.pdf', null, null],
    ]);
    expect([...moved.images.entries()]).toEqual([['blob:1', { blobId: 'n3', cid: 'c3', type: 'image/png', name: 'p.png', size: 5 }]]);
  });
});

describe('the composer’s keys', () => {
  const press = (init: KeyboardEventInit) => {
    const keys = { send: vi.fn(), close: vi.fn(), save: vi.fn() };
    const event = new KeyboardEvent('keydown', { ...init, cancelable: true });
    composerKeys(event, keys);
    return { keys, prevented: event.defaultPrevented };
  };

  it('sends with Ctrl+Enter, saves with Ctrl+S and closes with Escape', () => {
    expect(press({ key: 'Enter', ctrlKey: true }).keys.send).toHaveBeenCalledOnce();
    expect(press({ key: 'Enter', metaKey: true }).keys.send).toHaveBeenCalledOnce();
    const save = press({ key: 's', ctrlKey: true });
    expect(save.keys.save).toHaveBeenCalledOnce();
    expect(save.prevented).toBe(true);
    expect(press({ key: 'Escape' }).keys.close).toHaveBeenCalledOnce();
    const typing = press({ key: 's' });
    expect([typing.keys.send, typing.keys.save, typing.keys.close].some((fn) => fn.mock.calls.length)).toBe(false);
    expect(press({ key: 'S', ctrlKey: true, shiftKey: true }).keys.save).not.toHaveBeenCalled();
  });
});

describe('small parts', () => {
  it('knows formatting a switch to plain text would lose', () => {
    expect(hasFormatting('<p>Just text</p><p>More</p>')).toBe(false);
    for (const html of ['<p><strong>Bold</strong></p>', '<ul><li><p>a</p></li></ul>', '<p><a href="https://x.example">x</a></p>', '<img src="blob:1">', '<table><tr><td>1</td></tr></table>', '<p><span style="color: red">red</span></p>']) {
      expect(hasFormatting(html), html).toBe(true);
    }
  });

  it('reads a template’s recipients', () => {
    expect(recipientsOf('Ana Lima <ana@x.org>, "Doe, J" <j@y.org>; ravi@z.org')).toEqual([
      { name: 'Ana Lima', email: 'ana@x.org' },
      { name: 'Doe, J', email: 'j@y.org' },
      { email: 'ravi@z.org' },
    ]);
  });

  it('suggests the +tag the message was sent to, then tags used before', async () => {
    await setSetting('mail.plus_tags', ['news', 'shop']);
    const original = email({ to: [{ name: null, email: 'ana+bank@x.example' }], cc: [{ name: null, email: 'bo+x@y.example' }] });
    expect(knownTags(identity('i1', 'ana@x.example'), original)).toEqual(['bank', 'news', 'shop']);
    expect(knownTags(null, null)).toEqual(['news', 'shop']);
  });
});

describe('sending as a shared mailbox', () => {
  const me = { mail: { primary: 'ana@x.example', shared: [] }, user: { displayName: 'Ana Lima' } } as unknown as Me;
  const shared = { id: 'a2', isPersonal: false } as MailAccount;

  it('goes out from the shared address, with me as the sender when it is set to "on behalf of"', async () => {
    const from = fromFor(identity('i2', 'sales@x.example'), me, null);
    expect(from).toEqual({ email: 'sales@x.example' });
    expect(fromFor(identity('i1', 'ana@x.example'), me, 'news')).toEqual({ email: 'ana+news@x.example' });
    expect(onBehalfOf(shared, from, me)).toBeNull();
    await setSetting('mail.send_mode', { a2: 'behalf' });
    expect(onBehalfOf(shared, from, me)).toEqual({ email: 'ana@x.example', name: 'Ana Lima' });
    // My own account, or my own address: no Sender line.
    expect(onBehalfOf({ ...shared, isPersonal: true }, from, me)).toBeNull();
    expect(onBehalfOf(shared, { email: 'ANA@x.example' }, me)).toBeNull();
  });
});
