import { describe, expect, it } from 'vitest';
import type { Email } from '../data/types';
import { attribution, forwardHeaderHtml, forwardSubject, isAddress, parseMailto, parseRecipients, quoteText, replySubject } from './model';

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
