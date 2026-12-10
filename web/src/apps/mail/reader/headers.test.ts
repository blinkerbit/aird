import { describe, expect, it } from 'vitest';
import type { Email } from '../data/types';
import { arrivalHop, authLines, authResults, listName, looksForged, parseAuthResults, parseReceived, receivedTime, spamScore, spamVerdict, verifiedSender } from './headers';

const email = (headers: Record<string, unknown>): Email => ({ id: 'm1', ...headers });

const OURS = 'mx.aird.example; spf=pass (sender allowed) smtp.mailfrom=bounce.shop.example; dkim=pass header.d=shop.example header.s=s1; dmarc=pass header.from=shop.example policy.dmarc=reject';

describe('spamScore', () => {
  it('reads the score from whichever spam header there is', () => {
    expect(spamScore(email({ 'header:X-Spam-Score:asText': ' 5.3 ' }))).toBeCloseTo(5.3);
    expect(spamScore(email({ 'header:X-Spam-Status:asText': 'Yes, score=7.2 required=5.0 tests=X' }))).toBeCloseTo(7.2);
    expect(spamScore(email({ 'header:X-Spam-Result:asText': 'score=-1.5' }))).toBe(-1.5);
    expect(spamScore(email({ 'header:X-Spam-Status:asText': 'No, hits=2 required=5' }))).toBe(2);
    expect(spamScore(email({ 'header:X-Spam-Score:asText': 'none' }))).toBeNull();
    expect(spamScore(email({}))).toBeNull();
    // An empty header gives way to the next one.
    expect(spamScore(email({ 'header:X-Spam-Score:asText': ' ', 'header:X-Spam-Status:asText': 'Yes, score=7.2 required=5.0' }))).toBeCloseTo(7.2);
  });

  it("trusts the topmost header, the one Aird's server added", () => {
    const forged = email({ 'header:X-Spam-Status:asText:all': ['Yes, score=9.1 required=5.0', 'No, score=-20'] });
    expect(spamScore(forged)).toBeCloseTo(9.1);
    expect(spamVerdict(forged)).toBe(true);
    expect(spamVerdict(email({ 'header:X-Spam-Status:asText:all': ['No, score=0.4'] }))).toBe(false);
    expect(spamVerdict(email({}))).toBeNull();
  });
});

describe('authentication results', () => {
  it('reads each method, its result and its properties, without the comments', () => {
    const results = parseAuthResults(OURS);
    expect(results.get('spf')?.[0]).toEqual({ result: 'pass', props: { 'smtp.mailfrom': 'bounce.shop.example' } });
    expect(results.get('dkim')?.[0]?.props['header.d']).toBe('shop.example');
    expect(results.get('dmarc')?.[0]?.props['policy.dmarc']).toBe('reject');
    expect(parseAuthResults('').size).toBe(0);
    expect(parseAuthResults('mx; none').size).toBe(0);
  });

  it("uses only the topmost header: a sender's own forged one below it counts for nothing", () => {
    const forged = email({ 'header:Authentication-Results:asText:all': ['mx.aird.example; spf=fail smtp.mailfrom=evil.example; dkim=none; dmarc=fail header.from=bank.example', 'mx.aird.example; spf=pass; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example'], from: [{ email: 'alerts@bank.example' }] });
    expect(authResults(forged)).toEqual({ spf: 'fail', dkim: 'none', dmarc: 'fail' });
    expect(looksForged(forged)).toBe(true);
    expect(verifiedSender(forged)).toBe(false);
  });

  it('calls a sender verified on a DMARC pass, or a DKIM pass for the From domain', () => {
    const from = [{ email: 'orders@shop.example' }];
    expect(verifiedSender(email({ 'header:Authentication-Results:asText:all': [OURS], from }))).toBe(true);
    expect(verifiedSender(email({ 'header:Authentication-Results:asText:all': ['mx; dkim=pass header.d=mail.shop.example'], from }))).toBe(true);
    // Signed, but by someone else (a mailing service), and no DMARC.
    expect(verifiedSender(email({ 'header:Authentication-Results:asText:all': ['mx; dkim=pass header.d=sender.example; spf=pass'], from }))).toBe(false);
    // Two signatures: the From domain's passes.
    expect(verifiedSender(email({ 'header:Authentication-Results:asText:all': ['mx; dkim=pass header.d=sender.example; dkim=pass header.d=shop.example'], from }))).toBe(true);
    expect(verifiedSender(email({ from }))).toBe(false);
  });

  it('lists SPF, DKIM and DMARC with the domain each is about', () => {
    const lines = authLines(email({ 'header:Authentication-Results:asText:all': [OURS], from: [{ email: 'orders@shop.example' }] }));
    expect(lines).toEqual([
      { method: 'spf', result: 'pass', domain: 'bounce.shop.example' },
      { method: 'dkim', result: 'pass', domain: 'shop.example' },
      { method: 'dmarc', result: 'pass', domain: 'shop.example' },
    ]);
    // Received-SPF when Authentication-Results has no SPF.
    expect(authLines(email({ 'header:Received-SPF:asText:all': ['softfail (domain does not designate)'], from: [{ email: 'a@b.example' }] }))).toEqual([{ method: 'spf', result: 'softfail', domain: 'b.example' }]);
  });
});

describe('Received headers', () => {
  const stalwart = 'from mail-wm1-f45.google.com (mail-wm1-f45.google.com [192.0.2.45])\n\tby mx.aird.example (Stalwart SMTP) with ESMTPS id 1A2B\n\tfor <ana@aird.example>;\n\tTue, 08 Dec 2026 10:00:05 +0000';

  it('reads the sending server, its reverse DNS, address, the receiver and the time', () => {
    expect(parseReceived(stalwart)).toEqual({ helo: 'mail-wm1-f45.google.com', reverse: 'mail-wm1-f45.google.com', ip: '192.0.2.45', by: 'mx.aird.example', at: Date.parse('2026-12-08T10:00:05Z') });
    expect(parseReceived('from [203.0.113.9] (helo=odd) by mx.aird.example; Tue, 08 Dec 2026 10:00:05 +0000')).toMatchObject({ helo: '203.0.113.9', reverse: null, ip: '203.0.113.9' });
    expect(parseReceived('from x (unknown [198.51.100.7]) by mx; nonsense')).toMatchObject({ reverse: null, ip: '198.51.100.7', at: null });
  });

  it('finds where the message came in from the internet, skipping hops inside the server', () => {
    const local = 'from localhost (localhost [127.0.0.1]) by mx.aird.example; Tue, 08 Dec 2026 10:00:06 +0000';
    const mail = email({ 'header:Received:all': [local, stalwart] });
    expect(arrivalHop(mail)?.ip).toBe('192.0.2.45');
    expect(receivedTime(mail)).toBe(Date.parse('2026-12-08T10:00:06Z'));
    expect(arrivalHop(email({ 'header:Received:all': [local] }))).toBeNull();
  });
});

describe('listName', () => {
  const name = (id: string | null) => listName({ id, oneClick: false, urls: [] });

  it("reads the list's name, else its id", () => {
    expect(name('Harbour weekly <weekly.harbour.example>')).toBe('Harbour weekly');
    expect(name('"Quoted"<q.example>')).toBe('Quoted');
    expect(name('<weekly.harbour.example>')).toBe('weekly.harbour.example');
    expect(name('plain.list.example')).toBe('plain.list.example');
    expect(name(null)).toBeNull();
  });

  it('copes with odd brackets', () => {
    expect(name('x <a<b> y')).toBe('x  y');
    expect(name('only <unclosed')).toBe('only <unclosed');
    expect(name('a <> b <c>')).toBe('a  b <c>');
    expect(name('<><x.example>')).toBe('<x.example>');
    expect(name('<> <x.example>')).toBe('<x.example>');
    expect(name('<>')).toBeNull();
    expect(name('<>>')).toBe('>');
    expect(name(' <<a> ')).toBe('<a');
  });
});
