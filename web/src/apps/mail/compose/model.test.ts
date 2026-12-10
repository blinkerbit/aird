import { describe, expect, it } from 'vitest';
import type { Email } from '../data/types';
import type { Identity } from '../data/types';
import { addressedIdentity, attribution, baseAddress, cleanTag, emailObject, envelopeRecipients, externalRecipients, forwardHeaderHtml, forwardSubject, isAddress, leftovers, mentionsAttachment, parseMailto, parseRecipients, plusTag, quoteText, replyAddresses, replySubject, replyThreading, withPlusTag } from './model';

const email = (fields: Partial<Email>): Email => ({ id: 'm1', ...fields });

describe('addresses', () => {
  it('knows an address when it sees one', () => {
    for (const good of ['ana@example.com', ' ana@example.com ', 'a.b+c@mail.example.org', 'x@a.b', 'x@..b', 'x@b..', 'é@例え.テスト']) {
      expect(isAddress(good), good).toBe(true);
    }
    for (const bad of ['', 'ana', 'ana@', '@example.com', 'ana@example', 'ana@example.', 'ana@.com', 'a@b@c.d', 'a b@c.d', 'a@b c.d', 'a<b@c.d', 'a@b.c>', 'a,b@c.d', 'a;b@c.d', 'a:b@c.d', '"a"@b.c', 'a(b)@c.d', 'a@b.c\nd']) {
      expect(isAddress(bad), bad).toBe(false);
    }
  });

  it('reads recipients typed as text', () => {
    expect(parseRecipients('Ana <ana@x.org>, ravi@y.org; "Doe, J" <j@z.example>\nbad, <lone@w.example>, Name <not an address>')).toEqual([
      { name: 'Ana', email: 'ana@x.org' },
      { email: 'ravi@y.org' },
      { name: 'Doe, J', email: 'j@z.example' },
      { email: 'lone@w.example' },
    ]);
    expect(parseRecipients('a<b>c <d@e.example>, x>y <z@e.example>, <a@b.example> <c@d.example>, "Two\nLines" <t@e.example>, A <>')).toEqual([
      { name: 'a<b>c', email: 'd@e.example' },
      { name: 'x>y', email: 'z@e.example' },
      { name: '<a@b.example>', email: 'c@d.example' },
    ]);
    expect(parseRecipients('Odd <x<y@z.example>')).toEqual([]);
    expect(parseRecipients('<<a@b.example>')).toEqual([]);
    expect(parseRecipients('  ')).toEqual([]);
  });

  it('reads mailto: links', () => {
    expect(parseMailto('mailto:ana@x.org,Ravi%20%3Cravi@y.org%3E?cc=c@z.org&Subject=Hi%20there&body=Line&In-Reply-To=%3Cid@x%3E')).toEqual({
      to: [{ email: 'ana@x.org' }, { name: 'Ravi', email: 'ravi@y.org' }],
      cc: [{ email: 'c@z.org' }],
      bcc: [],
      subject: 'Hi there',
      body: 'Line',
      inReplyTo: '<id@x>',
    });
  });
});

describe('subjects', () => {
  it('adds one Re: and removes the prefixes other mail apps add', () => {
    expect(replySubject('Hello')).toBe('Re: Hello');
    expect(replySubject('Re: Hello')).toBe('Re: Hello');
    expect(replySubject('  RE : aw: Sv:Re[2]: Re [3] :  Hello')).toBe('Re: Hello');
    expect(replySubject('Res: Ref: Rif: Odp: Antw: Vs: Tr: Wg: R: Hello')).toBe('Re: Hello');
    expect(replySubject('Re[]: Hello')).toBe('Re: Re[]: Hello');
    expect(replySubject('Rex: Hello')).toBe('Re: Rex: Hello');
    expect(replySubject('Re2: Hello')).toBe('Re: Re2: Hello');
    expect(replySubject('Hello Re: there')).toBe('Re: Hello Re: there');
    expect(replySubject('Re:')).toBe('Re: ');
    expect(replySubject(null)).toBe('Re: ');
    expect(replySubject(undefined)).toBe('Re: ');
  });

  it('adds one Fwd:, removing forward then reply prefixes', () => {
    expect(forwardSubject('Hello')).toBe('Fwd: Hello');
    expect(forwardSubject('Fwd: FW: tr: Hello')).toBe('Fwd: Hello');
    expect(forwardSubject('Fwd: Re: Hello')).toBe('Fwd: Hello');
    expect(forwardSubject('Re: Fwd: Hello')).toBe('Fwd: Fwd: Hello');
    expect(forwardSubject('Enc: RV: I: Wg[2]: Hello')).toBe('Fwd: Hello');
    expect(forwardSubject('Fwdx: Hello')).toBe('Fwd: Fwdx: Hello');
    expect(forwardSubject(null)).toBe('Fwd: ');
  });
});

describe('quoting', () => {
  it('says who wrote the original', () => {
    expect(attribution(email({ from: [{ name: 'Ana', email: 'ana@x.org' }] }), 'Monday')).toBe('On Monday, Ana <ana@x.org> wrote:');
    expect(attribution(email({ from: [{ email: 'ana@x.org' }] }), 'Monday')).toBe('On Monday, ana@x.org wrote:');
    expect(attribution(email({ from: [{ name: '', email: 'ana@x.org' }] }), 'Monday')).toBe('On Monday, ana@x.org wrote:');
    expect(attribution(email({ from: null }), 'Monday')).toBe('On Monday,  wrote:');
  });

  it('quotes text and lists the forwarded headers', () => {
    expect(quoteText('one\n> two\r\nthree', 'Intro')).toBe('Intro\n> one\n>> two\n> three');
    const original = email({ from: [{ name: 'Ana <A>', email: 'ana@x.org' }], to: [{ email: 'b@y.org' }, { name: 'C', email: 'c@y.org' }], subject: 'Plans & more' });
    expect(forwardHeaderHtml(original, 'Mon 1 Jan', { title: 'Forwarded', from: 'From', date: 'Date', subject: 'Subject', to: 'To', cc: 'Cc' })).toBe(
      '<p>---------- Forwarded ----------<br>From: Ana &#60;A&#62; &#60;ana@x.org&#62;<br>Date: Mon 1 Jan<br>Subject: Plans &#38; more<br>To: b@y.org, C &#60;c@y.org&#62;</p>',
    );
  });
});

describe('replying', () => {
  const me = new Set(['me@x.org']);

  it('answers Reply-To, else the sender; Reply all adds the others but not me', () => {
    const original = email({ from: [{ name: 'Ana', email: 'ana@y.org' }], replyTo: [{ email: 'list@y.org' }], to: [{ email: 'me@x.org' }, { email: 'bo@y.org' }], cc: [{ email: 'ME+news@x.org' }, { email: 'cy@y.org' }] });
    expect(replyAddresses(original, me, false)).toEqual({ to: [{ email: 'list@y.org' }], cc: [] });
    expect(replyAddresses(original, me, true)).toEqual({ to: [{ email: 'list@y.org' }], cc: [{ email: 'bo@y.org' }, { email: 'cy@y.org' }] });
    // Replying to what I sent goes to the people I sent it to.
    const mine = email({ from: [{ email: 'me@x.org' }], to: [{ name: 'Bo', email: 'bo@y.org' }] });
    expect(replyAddresses(mine, me, false)).toEqual({ to: [{ name: 'Bo', email: 'bo@y.org' }], cc: [] });
  });

  it('threads under the original', () => {
    expect(replyThreading(email({ messageId: ['c@y'], references: ['a@y', 'b@y'] }))).toEqual({ inReplyTo: ['c@y'], references: ['a@y', 'b@y', 'c@y'] });
    expect(replyThreading(email({ messageId: ['c@y'], inReplyTo: ['b@y'] }))).toEqual({ inReplyTo: ['c@y'], references: ['b@y', 'c@y'] });
  });
});

describe('plus addresses', () => {
  it('reads, adds and replaces a +tag', () => {
    expect(baseAddress(' Ana+News@X.org ')).toBe('ana@x.org');
    expect(baseAddress('+only@x.org')).toBe('+only@x.org');
    expect(plusTag('ana+news@x.org')).toBe('news');
    expect(plusTag('ana+@x.org')).toBeNull();
    expect(plusTag('ana@x.org')).toBeNull();
    expect(withPlusTag('ana@x.org', 'shop')).toBe('ana+shop@x.org');
    expect(withPlusTag('ana+old@x.org', 'new')).toBe('ana+new@x.org');
    expect(withPlusTag('ana@x.org', null)).toBe('ana@x.org');
  });

  it('cleans a typed tag', () => {
    expect(cleanTag(' +Bank statements! ')).toBe('Bank-statements');
    expect(cleanTag('--a  b--')).toBe('a-b');
    expect(cleanTag('é.t_é')).toBe('é.t_é');
    expect(cleanTag('x'.repeat(50))).toHaveLength(40);
  });

  it('replies from the address the message came to, its +tag kept', () => {
    const identity = (id: string, address: string): Identity => ({ id, email: address });
    const ids = [identity('i1', 'ana@x.org'), identity('i2', 'team@x.org'), identity('i3', '*@shop.example')];
    expect(addressedIdentity(ids, email({ to: [{ email: 'bo@y.org' }], cc: [{ email: 'Team@x.org' }] }))).toEqual({ identity: ids[1], tag: null });
    expect(addressedIdentity(ids, email({ to: [{ email: 'ana+bank@x.org' }] }))).toEqual({ identity: ids[0], tag: 'bank' });
    expect(addressedIdentity(ids, email({ to: [{ email: 'list@lists.org' }] }), ['ana@x.org'])).toEqual({ identity: ids[0], tag: null });
    expect(addressedIdentity(ids, email({ to: [{ email: 'sales@shop.example' }] }))).toEqual({ identity: ids[2], tag: null });
    expect(addressedIdentity(ids, email({ to: [{ email: 'bo@y.org' }] }))).toBeNull();
  });
});

describe('checks before sending', () => {
  it('notices an attachment mentioned in what was written, not in the quote', () => {
    expect(mentionsAttachment('Please see the attached report.')).toBe(true);
    expect(mentionsAttachment('Ich habe die Datei im Anhang.')).toBe(true);
    expect(mentionsAttachment('添付ファイルをご確認ください')).toBe(true);
    expect(mentionsAttachment('Thanks, see you soon')).toBe(false);
    expect(mentionsAttachment('Thanks!\n> I attached the file')).toBe(false);
    expect(mentionsAttachment('Thanks!\nOn Monday, Ana <ana@x.org> wrote:\nThe file is attached')).toBe(false);
  });

  it('finds what a template or a note left behind', () => {
    expect(leftovers('Hi {{name}}, from [COMPANY]. TODO: price. TODO again, {{name}}; FIXME')).toEqual(['{{name}}', '[COMPANY]', 'TODO']);
    expect(leftovers('Hi Ana, see [1] and the TODOs list')).toEqual([]);
  });

  it('knows who is outside my domains', () => {
    expect(externalRecipients([{ email: 'a@x.org' }, { email: 'b@Y.org' }, { email: 'c@X.ORG' }], new Set(['x.org']))).toEqual([{ email: 'b@Y.org' }]);
  });
});

describe('the draft as it is saved', () => {
  const base = {
    from: { name: 'Team', email: 'team@x.org' },
    sender: null,
    to: [{ email: 'bo@y.org' }],
    cc: [{ email: 'BO@y.org' }],
    bcc: [{ email: 'cy@y.org' }],
    replyTo: [],
    subject: 'Plans',
    html: '<p>Hi <img src="cid:c1"></p>',
    text: 'Hi',
    attachments: [
      { blobId: 'b1', type: 'image/png', name: 'chart.png', size: 5, cid: 'c1' },
      { blobId: 'b2', type: 'application/pdf', name: 'plan.pdf', size: 9 },
    ],
    inReplyTo: [],
    references: [],
    receipt: false,
    priority: 'normal' as const,
  };

  it('has both bodies, pictures inline in the HTML and files as attachments', () => {
    expect(emailObject(base, 'drafts', { $draft: true, $seen: true })).toEqual({
      mailboxIds: { drafts: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: 'Team', email: 'team@x.org' }],
      to: [{ email: 'bo@y.org' }],
      cc: [{ email: 'BO@y.org' }],
      bcc: [{ email: 'cy@y.org' }],
      subject: 'Plans',
      bodyValues: { text: { value: 'Hi' }, html: { value: '<p>Hi <img src="cid:c1"></p>' } },
      textBody: [{ partId: 'text', type: 'text/plain' }],
      htmlBody: [
        { partId: 'html', type: 'text/html' },
        { blobId: 'b1', type: 'image/png', name: 'chart.png', disposition: 'inline', cid: 'c1' },
      ],
      attachments: [{ blobId: 'b2', type: 'application/pdf', name: 'plan.pdf', disposition: 'attachment' }],
    });
    // Plain text: one text body.
    expect(emailObject({ ...base, html: null, attachments: [] }, 'drafts', {})).toMatchObject({ bodyValues: { text: { value: 'Hi' } }, textBody: [{ partId: 'text' }], htmlBody: [{ partId: 'text' }], attachments: [] });
  });

  it('asks for a read receipt, sets the priority, and names the real sender of a shared address', () => {
    const object = emailObject({ ...base, receipt: true, priority: 'high', sender: { name: 'Ana', email: 'ana@x.org' }, replyTo: [{ email: 'help@x.org' }], messageId: 'm1@x.org' }, 'drafts', {});
    expect(object).toMatchObject({
      'header:Disposition-Notification-To:asAddresses': [{ name: 'Team', email: 'team@x.org' }],
      'header:Importance:asText': 'High',
      'header:X-Priority:asText': '1',
      sender: [{ name: 'Ana', email: 'ana@x.org' }],
      replyTo: [{ email: 'help@x.org' }],
      messageId: ['m1@x.org'],
    });
    expect(emailObject({ ...base, priority: 'low' }, 'drafts', {})).toMatchObject({ 'header:Importance:asText': 'Low', 'header:X-Priority:asText': '5' });
    expect(emailObject(base, 'drafts', {})).not.toHaveProperty('header:Importance:asText');
  });

  it('sends one copy to each person, whatever the case of the address', () => {
    expect(envelopeRecipients(base)).toEqual(['bo@y.org', 'cy@y.org']);
  });
});
