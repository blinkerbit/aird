// References in mail: pill links and plain-text links on the way out, and
// reading Aird links (unwrapped from Safe Links and Google redirects) on the way in.
import { describe, expect, it } from 'vitest';
import type { RefToken, ResolvedRef } from '@contracts/refs';
import { findTokens } from './parse';
import { fromMailHtml, linkRefsInHtml, linkRefsInText, mailLabel, PILL_STYLE, refFromHref, refUrl, toMailHtml, toMailText, unwrapLink } from './mail';

const ORIGIN = 'https://example.net';
const list: RefToken = { kind: 'list', name: 'groceries-nov7-ab12' };
const person: RefToken = { kind: 'person', name: 'lakshmi' };

function resolved(token: RefToken, title: string, state: ResolvedRef['state'] = 'ok'): ResolvedRef {
  return { ...token, state, canOpen: state === 'ok', title };
}

const lookup = new Map<string, ResolvedRef>([
  ['list:groceries-nov7-ab12', resolved(list, 'Groceries')],
  ['person:lakshmi', resolved(person, 'Lakshmi Rao')],
  ['poll:old', resolved({ kind: 'poll', name: 'old' }, 'Old poll', 'gone')],
  ['meet:secret', resolved({ kind: 'meet', name: 'secret' }, '', 'hidden')],
]);

describe('writing mail', () => {
  it('makes the /r/ address, a line in two parts', () => {
    expect(refUrl(list, `${ORIGIN}/`)).toBe(`${ORIGIN}/r/list/groceries-nov7-ab12`);
    expect(refUrl({ kind: 'line', name: 'groceries/milk-ab12' }, ORIGIN)).toBe(`${ORIGIN}/r/line/groceries/milk-ab12`);
  });

  it('labels by title, people with @', () => {
    expect(mailLabel(list, lookup.get('list:groceries-nov7-ab12'))).toBe('$$ Groceries');
    expect(mailLabel(person, lookup.get('person:lakshmi'))).toBe('@Lakshmi Rao');
    expect(mailLabel(list, null)).toBe('$$groceries-nov7-ab12');
  });

  it('a pill link with inline styles', () => {
    const html = toMailHtml(list, lookup.get('list:groceries-nov7-ab12'), ORIGIN);
    expect(html).toBe(`<a href="${ORIGIN}/r/list/groceries-nov7-ab12" style="${PILL_STYLE}">$$ Groceries</a>`);
    expect(PILL_STYLE).toContain('background-color:rgb(');
    expect(PILL_STYLE).toContain('color:rgb(');
  });

  it('escapes titles', () => {
    const html = toMailHtml(list, resolved(list, '<b>Tom & Jerry</b>'), ORIGIN);
    expect(html).toContain('&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;');
  });

  it('a gone item, or one nobody can name, is plain text', () => {
    expect(toMailHtml({ kind: 'poll', name: 'old' }, lookup.get('poll:old'), ORIGIN)).toBe('%% Old poll');
    expect(toMailHtml({ kind: 'meet', name: 'secret' }, lookup.get('meet:secret'), ORIGIN)).toBe('//secret');
  });

  it('the plain-text part reads as words and a link', () => {
    expect(toMailText(list, lookup.get('list:groceries-nov7-ab12'), ORIGIN)).toBe(`Groceries (list) <${ORIGIN}/r/list/groceries-nov7-ab12>`);
    expect(toMailText(person, lookup.get('person:lakshmi'), ORIGIN)).toBe(`@Lakshmi Rao <${ORIGIN}/r/person/lakshmi>`);
  });

  it('links every reference in a text body', () => {
    const text = linkRefsInText('Buy $$groceries-nov7-ab12, ask @lakshmi. \\@not', lookup, ORIGIN);
    expect(text).toBe(`Buy Groceries (list) <${ORIGIN}/r/list/groceries-nov7-ab12>, ask @Lakshmi Rao <${ORIGIN}/r/person/lakshmi>. @not`);
  });

  it('links references in HTML but not inside links or code', () => {
    const html = linkRefsInHtml(`<p>See $$groceries-nov7-ab12 <a href="/x">@lakshmi</a> <code>@lakshmi</code> \\#kept</p>`, lookup, ORIGIN);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const links = [...doc.querySelectorAll('a')];
    expect(links).toHaveLength(2);
    expect(links[0]!.getAttribute('href')).toBe(`${ORIGIN}/r/list/groceries-nov7-ab12`);
    expect(links[0]!.textContent).toBe('$$ Groceries');
    expect(links[1]!.getAttribute('href')).toBe('/x');
    expect(doc.querySelector('code')!.textContent).toBe('@lakshmi');
    expect(doc.body.textContent).toContain('#kept');
    expect(doc.body.textContent).not.toContain('\\#kept');
  });

  it('round-trips: a written link reads back as the same token', () => {
    const html = linkRefsInHtml('Hi $$groceries-nov7-ab12 and @lakshmi and $$groceries/milk-ab12', lookup, ORIGIN);
    const links = fromMailHtml(html, [ORIGIN]);
    expect(links.map((link) => link.token)).toEqual([list, person, { kind: 'line', name: 'groceries/milk-ab12' }]);
    const text = linkRefsInText('Hi $$groceries-nov7-ab12', lookup, ORIGIN);
    const url = text.slice(text.indexOf('<') + 1, text.lastIndexOf('>'));
    expect(refFromHref(url, [ORIGIN])?.token).toEqual(list);
  });
});

describe('reading mail', () => {
  it('unwraps Outlook Safe Links and Google redirects, nested too', () => {
    const real = `${ORIGIN}/r/list/groceries-nov7-ab12`;
    const safe = `https://nam12.safelinks.protection.outlook.com/?url=${encodeURIComponent(real)}&data=05%7C01`;
    expect(unwrapLink(safe)).toBe(real);
    const teams = `https://statics.teams.cdn.office.net/evergreen-assets/safelinks/1/atp-safelinks.html?url=${encodeURIComponent(real)}`;
    expect(unwrapLink(teams)).toBe(real);
    const google = `https://www.google.com/url?q=${encodeURIComponent(real)}&sa=D`;
    expect(unwrapLink(google)).toBe(real);
    const nested = `https://www.google.co.in/url?q=${encodeURIComponent(safe)}`;
    expect(unwrapLink(nested)).toBe(real);
  });

  it('leaves other links alone', () => {
    expect(unwrapLink('https://example.com/?url=https://x.org')).toBe('https://example.com/?url=https://x.org');
    expect(unwrapLink('https://nam12.safelinks.protection.outlook.com/?url=javascript:alert(1)')).toContain('safelinks');
    expect(unwrapLink('not a url')).toBe('not a url');
  });

  it('reads /r/ links, meeting links and section links by id', () => {
    expect(refFromHref(`${ORIGIN}/r/poll/trip`, [ORIGIN])?.token).toEqual({ kind: 'poll', name: 'trip' });
    expect(refFromHref(`${ORIGIN}/meet/standup-1a2b`, [ORIGIN])?.token).toEqual({ kind: 'meet', name: 'standup-1a2b' });
    expect(refFromHref(`${ORIGIN}/lists?id=L12`, [ORIGIN])?.entity).toEqual({ kind: 'list', id: 'L12' });
    expect(refFromHref(`${ORIGIN}/lists#L12`, [ORIGIN])?.entity).toEqual({ kind: 'list', id: 'L12' });
    expect(refFromHref(`${ORIGIN}/polls?id=P1`, [ORIGIN])?.entity).toEqual({ kind: 'poll', id: 'P1' });
    expect(refFromHref(`${ORIGIN}/mail?email=M1&emailAccount=a1`, [ORIGIN])?.entity).toEqual({ kind: 'mail', id: 'M1', accountId: 'a1' });
  });

  it('ignores other sites, other schemes and crafted names', () => {
    expect(refFromHref('https://evil.example/r/list/groceries', [ORIGIN])).toBeNull();
    expect(refFromHref('javascript:alert(1)', [ORIGIN])).toBeNull();
    expect(refFromHref(`${ORIGIN}/r/list/Groceries`, [ORIGIN])).toBeNull();
    expect(refFromHref(`${ORIGIN}/r/list/a%20b`, [ORIGIN])).toBeNull();
    expect(refFromHref(`${ORIGIN}/r/list/a/b/c`, [ORIGIN])).toBeNull();
    expect(refFromHref(`${ORIGIN}/r/nope/x`, [ORIGIN])).toBeNull();
    expect(refFromHref(`${ORIGIN}/files/x`, [ORIGIN])).toBeNull();
    expect(refFromHref('', [ORIGIN])).toBeNull();
  });

  it('collects the links of a received mail with their text', () => {
    const real = `${ORIGIN}/r/list/groceries-nov7-ab12`;
    const html = `<p><a href="https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(real)}">$$ Groceries</a> <a href="https://x.org">x</a></p>`;
    const [link, ...rest] = fromMailHtml(html, [ORIGIN]);
    expect(rest).toEqual([]);
    expect(link).toMatchObject({ url: real, text: '$$ Groceries', token: list });
    expect(findTokens(`$$${link!.token!.name}`)).toHaveLength(1);
  });
});
