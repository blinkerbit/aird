import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import type { Email } from '../data/types';
import { readCompose } from '../state/compose-route';
import { assembleBody } from './body';
import type { MailEditor } from './editor';
import { prepare } from './prepare';

// Messages and their bodies as the server would give them.
const store = vi.hoisted(() => ({ emails: new Map<string, unknown>(), bodies: new Map<string, unknown>() }));

vi.mock('../data/load', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadRecords: (_where: unknown, ids: readonly string[]) => Promise.resolve(new Map(ids.flatMap((id) => (store.emails.has(id) ? [[id, store.emails.get(id)]] : [])))),
}));
vi.mock('../data/bodies', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadBody: (_account: string, id: string) => (store.bodies.has(id) ? Promise.resolve(store.bodies.get(id)) : Promise.reject(new Error('none'))),
}));

const put = (email: Email, body?: { html: string; text: string; rich: boolean }) => {
  store.emails.set(email.id, email);
  if (body) store.bodies.set(email.id, { ...body, truncated: false, inline: [] });
};

const target = (value: string) => {
  const parsed = readCompose(value);
  if (!parsed) throw new Error(value);
  return parsed;
};

beforeEach(async () => {
  store.emails.clear();
  store.bodies.clear();
  await setSetting('mail.signature_delimiter', true);
  await setSetting('mail.company_signature', { html: '<p>Example Co</p>', text: 'Example Co' });
});

describe('continuing a draft', () => {
  it('takes back what was written, and keeps its From, priority and receipt as they were', async () => {
    const editor = { getHTML: () => '<p>Draft text</p>', getText: () => 'Draft text' } as unknown as MailEditor;
    const saved = assembleBody({ plain: false, text: '', editor, signature: { html: '<p>Ana</p>', text: 'Ana' }, quote: null, footer: true, fields: { name: 'Ana', first_name: 'Ana', email: 'ana@x.example', date: '' }, images: new Map() });
    put(
      {
        id: 'd1',
        subject: 'Plans',
        from: [{ name: 'Team', email: 'team+news@x.example' }],
        to: [{ name: 'Ben', email: 'ben@y.example' }],
        cc: [],
        bcc: [{ email: 'boss@x.example' }],
        'header:Importance:asText': 'high',
        'header:Disposition-Notification-To:asAddresses': [{ email: 'team@x.example' }],
      },
      { html: saved.html ?? '', text: saved.text, rich: true },
    );
    const initial = await prepare(target('draft:a1:d1'), 'a1', new Set());
    expect(initial).toMatchObject({
      account: 'a1',
      draftId: 'd1',
      subject: 'Plans',
      to: [{ name: 'Ben', email: 'ben@y.example' }],
      bcc: [{ email: 'boss@x.example' }],
      html: '<p>Draft text</p>',
      plain: false,
      fromEmail: 'team+news@x.example',
      priority: 'high',
      receipt: true,
      // They were in the draft: added once more, they appear once.
      signature: true,
      footer: true,
    });
  });

  it('keeps a plain-text draft as it is, adding no second signature or footer', async () => {
    put({ id: 'd2', subject: 'Note', from: [{ email: 'ana@x.example' }], to: [] }, { html: '<p>Hi</p><p>-- </p><p>Ana</p>', text: 'Hi\n-- \nAna', rich: false });
    const initial = await prepare(target('draft:a1:d2'), 'a1', new Set());
    expect(initial).toMatchObject({ plain: true, text: 'Hi\n-- \nAna', signature: false, footer: false, priority: 'normal', receipt: false, fromEmail: 'ana@x.example' });
  });
});

describe('replying and forwarding', () => {
  const original = {
    id: 'e1',
    subject: 'AW: Plans',
    from: [{ name: 'Ben', email: 'ben@y.example' }],
    to: [{ name: 'Ana', email: 'ana@x.example' }, { email: 'cy@y.example' }],
    cc: [{ email: 'ana+lists@x.example' }],
    messageId: ['m1@y.example'],
    references: ['m0@y.example'],
    sentAt: '2026-12-09T10:00:00Z',
    attachments: [
      { partId: '2', blobId: 'pic', type: 'image/png', name: 'logo.png', size: 5, cid: '<logo1>', disposition: 'inline' },
      { partId: '3', blobId: 'doc', type: 'application/pdf', name: 'plan.pdf', size: 9, disposition: 'attachment' },
    ],
  } as unknown as Email;

  beforeEach(() => {
    put(original, { html: '<p>The plan <img src="cid:logo1"></p>', text: 'The plan', rich: true });
  });

  it('replies to the sender, or to everyone but me, quoting the original under who wrote it', async () => {
    const reply = await prepare(target('reply:a1:e1'), 'a1', new Set(['ana@x.example']));
    expect(reply).toMatchObject({ to: [{ name: 'Ben', email: 'ben@y.example' }], cc: [], subject: 'Re: Plans', inReplyTo: ['m1@y.example'], references: ['m0@y.example', 'm1@y.example'], original: { id: 'e1' } });
    expect(reply.quote?.html).toContain('<blockquote');
    expect(reply.quote?.text).toMatch(/Ben <ben@y\.example>[^\n]*\n> The plan$/);
    const all = await prepare(target('replyAll:a1:e1'), 'a1', new Set(['ana@x.example']));
    // My own +tag address is left out too.
    expect(all).toMatchObject({ to: [{ name: 'Ben', email: 'ben@y.example' }], cc: [{ email: 'cy@y.example' }] });
  });

  it('forwards inline with the files sent again, pictures in the text kept as they were', async () => {
    const forward = await prepare(target('forward:a1:e1'), 'a1', new Set());
    expect(forward.subject).toBe('Fwd: Plans');
    expect(forward.quote?.html).toContain(t('mail.compose.forwarded'));
    expect(forward.quote?.html).toContain('<img src="cid:logo1">');
    expect(forward.attachments.map((file) => [file.name, file.blobId, file.cid ?? null])).toEqual([
      ['logo.png', 'pic', 'logo1'],
      ['plan.pdf', 'doc', null],
    ]);
  });

  it('edits a message as new: same people, subject, text and files', async () => {
    const again = await prepare(target('editAsNew:a1:e1'), 'a1', new Set());
    expect(again).toMatchObject({ to: original.to, cc: original.cc, subject: 'AW: Plans', text: 'The plan', original: null, draftId: null });
    // The picture shows in the editor and goes out again as the same inline part.
    expect(again.html).not.toContain('cid:');
    expect([...again.images.values()]).toEqual([{ blobId: 'pic', cid: 'logo1', type: 'image/png', name: 'logo.png', size: 5 }]);
    expect(again.attachments.map((file) => file.name)).toEqual(['plan.pdf']);
  });
});

describe('forwarding and the rest', () => {
  it('forwards several messages as attachments, one .eml each', async () => {
    put({ id: 'e1', subject: 'First: report', blobId: 'b1', size: 100 });
    put({ id: 'e2', subject: 'Second', blobId: 'b2', size: 200 });
    put({ id: 'e3', subject: '', blobId: 'b3', size: 300 });
    const initial = await prepare(target('attach:a1:e1,e2,e3'), 'a1', new Set());
    expect(initial.subject).toBe(`Fwd: First: report ${t('mail.compose.andMore.other', { count: 2 })}`);
    expect(initial.attachments.map((file) => [file.name, file.type, file.blobId])).toEqual([
      ['First report.eml', 'message/rfc822', 'b1'],
      ['Second.eml', 'message/rfc822', 'b2'],
      [`${t('mail.list.noSubject')}.eml`, 'message/rfc822', 'b3'],
    ]);
    expect(initial.originals.map((email) => email.id)).toEqual(['e1', 'e2', 'e3']);
  });

  it('opens a redirect with no signature or footer, and a mailto: link with its fields', async () => {
    put({ id: 'e1', subject: 'Invoice' });
    expect(await prepare(target('redirect:a1:e1'), 'a1', new Set())).toMatchObject({ subject: 'Invoice', signature: false, footer: false });
    const mailto = await prepare(target('mailto:ana@x.example?cc=bo@y.example&subject=Hi%20there&body=Line%20one'), 'a1', new Set());
    expect(mailto).toMatchObject({ account: 'a1', to: [{ email: 'ana@x.example' }], cc: [{ email: 'bo@y.example' }], subject: 'Hi there', html: '<p>Line one</p>', text: 'Line one' });
  });
});
