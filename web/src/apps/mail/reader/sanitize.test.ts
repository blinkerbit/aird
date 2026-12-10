// @vitest-environment jsdom
// jsdom, not happy-dom: DOMPurify (under @lib/sanitize) reads node names
// through Node.prototype, where happy-dom answers '' for elements.
import { describe, expect, it } from 'vitest';
import { cleanHtml, isTrackerUrl, remoteImages } from './sanitize';

const PROXIED = '/api/mail/img/abc123';
const REMOTE = 'https://cdn.example.com/banner.png';

const block = { images: { kind: 'block' as const }, inline: () => null };

describe('isTrackerUrl', () => {
  it('knows open-tracking URLs of mailing services', () => {
    for (const url of [
      'https://x.list-manage.com/track/open.php?u=1',
      'https://list-manage.com/open',
      'https://X.MAILCHIMP.COM/OPEN',
      'https://o1.sendgrid.net/wf/open?upn=1',
      'https://mandrillapp.com/track/open.php',
      'https://email.mailgun.org/o/pixel.gif',
      'https://t.hubspotemail.net/e2t/to/beacon',
      'https://track.hs-analytics.net/open',
      'https://cl.exacttarget.com/open.aspx',
      'https://x.mktoresp.com/trk/open',
      'https://sparkpostmail.com/q/open',
      'https://e.customer.io/e/o/open',
      'https://trk.klclick.com/pixel',
      'https://pixel.example.com/x/open.gif',
      'https://a.track.example/open',
      'https://open.example/pixel',
    ]) {
      expect(isTrackerUrl(url), url).toBe(true);
    }
  });

  it('leaves other URLs alone', () => {
    for (const url of [
      'https://mailchimp.com/about',
      'https://example.com/open',
      'https://notlist-manage.com/open',
      'https://list-manage.com.example/open',
      'https://pixel.exa-mple.com/open',
      'https://pixel/open',
      'https://pixels.example.com/open',
      'https://example.com/opening',
      'not a url /open',
    ]) {
      expect(isTrackerUrl(url), url).toBe(false);
    }
  });
});

describe('cleanHtml', () => {
  it('shows remote pictures through the image proxy', () => {
    const cleaned = cleanHtml(`<p>Hi</p><img src="${REMOTE}" alt="Banner">`, { images: { kind: 'proxy', map: new Map([[REMOTE, PROXIED]]) }, inline: () => null });
    expect(cleaned.html).toContain(`src="${PROXIED}"`);
    expect(cleaned.html).not.toContain('cdn.example.com');
    expect(cleaned.remote).toEqual([REMOTE]);
    expect(cleaned.blocked).toBe(0);
  });

  it('drops a remote picture the proxy refused', () => {
    const cleaned = cleanHtml(`<img src="${REMOTE}" alt="Banner">`, { images: { kind: 'proxy', map: new Map([[REMOTE, null]]) }, inline: () => null });
    expect(cleaned.html).not.toContain('cdn.example.com');
  });

  it('holds remote pictures back, counts them and leaves a placeholder', () => {
    const cleaned = cleanHtml(`<img src="${REMOTE}" alt="Banner"><img src="https://cdn.example.com/b.png" alt="">`, block);
    expect(cleaned.blocked).toBe(2);
    expect(cleaned.html).not.toContain('cdn.example.com');
    const doc = new DOMParser().parseFromString(cleaned.html, 'text/html');
    expect(doc.querySelectorAll('img[data-aird-held]')).toHaveLength(2);
    expect(remoteImages(`<img src="${REMOTE}">`)).toEqual([REMOTE]);
  });

  it('collects cid: references and shows the ones it has', () => {
    const blob = 'blob:https://aird.example/1f0e';
    const cleaned = cleanHtml('<img src="cid:Logo@Shop" alt="Logo"><img src="cid:later@shop" alt="">', { images: { kind: 'block' }, inline: (ref) => (ref === 'cid:logo@shop' ? blob : null) });
    expect(cleaned.cids).toEqual(['cid:logo@shop', 'cid:later@shop']);
    expect(cleaned.html).toContain(`src="${blob}"`);
    // Pictures in the message itself aren't remote: nothing is held back.
    expect(cleaned.blocked).toBe(0);
  });

  it('drops tracking pixels and counts them', () => {
    const cleaned = cleanHtml(
      ['<img src="https://cdn.example.com/p.gif" width="1" height="1" alt="">', '<img src="https://x.list-manage.com/track/open.php?u=1" alt="">', '<img src="https://cdn.example.com/q.gif" style="display: none" alt="">', `<img src="${REMOTE}" alt="Banner">`].join(''),
      block,
    );
    expect(cleaned.trackers).toBe(3);
    // Only the real picture is held back (and left as a placeholder).
    expect(cleaned.blocked).toBe(1);
    expect(new DOMParser().parseFromString(cleaned.html, 'text/html').querySelectorAll('img')).toHaveLength(1);
  });

  it('counts links that name one site and go to another', () => {
    const cleaned = cleanHtml('<a href="https://evil.example/login">https://bank.example.com</a> <a href="https://www.bank.example.com/x">bank.example.com</a> <a href="https://evil.example">Click here</a>', block);
    expect(cleaned.deceptive).toBe(1);
  });

  it('lets no script, handler or javascript: link through', () => {
    const cleaned = cleanHtml('<script>alert(1)</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">x</a><svg><script>alert(2)</script></svg><iframe src="https://evil.example"></iframe><form action="https://evil.example"><input name="p"></form>', block);
    const html = cleaned.html.toLowerCase();
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<form');
  });

  it('keeps the message style, without remote fonts', () => {
    const cleaned = cleanHtml('<html><head><style>@font-face { font-family: X; src: url(https://fonts.example/x.woff2); } p { color: red; }</style></head><body><p>Hi</p></body></html>', block);
    expect(cleaned.css).toContain('color');
    expect(cleaned.css).not.toContain('fonts.example');
    expect(cleaned.html).not.toContain('<style');
  });

  it("doesn't let a message take focus or be edited", () => {
    const cleaned = cleanHtml('<div contenteditable="true" tabindex="0" accesskey="x" autofocus>Hi</div>', block);
    for (const name of ['contenteditable', 'tabindex', 'accesskey', 'autofocus']) expect(cleaned.html).not.toContain(name);
  });
});
