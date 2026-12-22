// References in received mail: which links become chips (Aird's own /r/
// links, plain Aird links, and both wrapped by Safe Links or Google), which
// read as mentions (and mine stand out), and the frame's CSS for them in
// light and dark.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { PILL_STYLE } from '@lib/refs/mail';
import { buildDocument, type FrameLook } from './frame';
import { ENTITY_ATTR, isMarked, markRefs, REF_ATTR, tokenFor, tokenOf, type RefMarks } from './refs';

const ORIGIN = 'https://aird.example';
const MARKS: RefMarks = { origins: [ORIGIN], username: 'ana', addresses: new Set(['ana@aird.example', 'ana.lima@corp.example']) };
const LOOK: FrameLook = { dark: false, textSize: 100, fit: true, myFont: false, mono: false };

function marked(html: string): Document {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  markRefs(doc, MARKS);
  return doc;
}

const safeLink = (url: string) => `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(url)}&data=05%7C02`;

describe('reference links in a message', () => {
  it("makes Aird's /r/ pill links chips, without the sender's colours", () => {
    const doc = marked(`<p><a href="${ORIGIN}/r/list/groceries" style="${PILL_STYLE}">$$ Groceries</a></p>`);
    const anchor = doc.querySelector('a');
    expect(anchor?.getAttribute(REF_ATTR)).toBe('list:groceries');
    expect(anchor?.classList.contains('aird-ref')).toBe(true);
    expect(anchor?.hasAttribute('style')).toBe(false);
    expect(anchor?.getAttribute('aria-haspopup')).toBe('dialog');
    expect(anchor ? tokenOf(anchor) : null).toEqual({ kind: 'list', name: 'groceries' });
  });

  it('sees through Outlook Safe Links and Google redirects', () => {
    const poll = safeLink(ORIGIN + '/r/poll/lunch');
    const meet = encodeURIComponent(ORIGIN + '/meet/standup');
    const doc = marked(`<a href="${poll}">%% Lunch?</a> <a href="https://www.google.com/url?q=${meet}&sa=D">// Standup</a>`);
    expect([...doc.querySelectorAll('a')].map((anchor) => anchor.getAttribute(REF_ATTR))).toEqual(['poll:lunch', 'meet:standup']);
  });

  it('keeps a plain Aird link by id for naming when it is hovered', () => {
    const wrapped = safeLink(ORIGIN + '/mail?email=M9&account=acc2');
    const doc = marked(`<a href="${ORIGIN}/lists?id=L123">Our list</a> <a href="${wrapped}">That mail</a>`);
    const [list, mail] = [...doc.querySelectorAll('a')];
    expect(JSON.parse(list?.getAttribute(ENTITY_ATTR) ?? 'null')).toEqual({ kind: 'list', id: 'L123' });
    expect(JSON.parse(mail?.getAttribute(ENTITY_ATTR) ?? 'null')).toEqual({ kind: 'mail', id: 'M9', accountId: 'acc2' });
    expect(list?.classList.contains('aird-ref-link')).toBe(true);
    expect(list ? tokenOf(list) : 'x').toBeNull();
  });

  it('leaves other links alone: other sites, look-alike hosts, Aird pages that are no item', () => {
    const doc = marked(`<a href="https://aird.example.evil.test/r/list/x">x</a> <a href="https://elsewhere.example/r/list/x">y</a> <a href="${ORIGIN}/files">Files</a> <a href="${ORIGIN}/r/list/a/b/c">bad</a>`);
    expect([...doc.querySelectorAll('a')].some((anchor) => isMarked(anchor))).toBe(false);
  });

  it('reads "@Name" mailto: links as mentions, and mine stand out', () => {
    const doc = marked('<a href="mailto:Ana@aird.example">@Ana</a> <a href="mailto:ravi@aird.example">@Ravi</a> <a href="mailto:ana@aird.example">write to me</a>');
    const [me, ravi, plain] = [...doc.querySelectorAll('a')];
    expect(me?.className).toBe('aird-mention aird-mention-me');
    expect(ravi?.className).toBe('aird-mention');
    expect(plain?.className).toBe('');
  });

  it('marks a /r/person link to me as a mention of me', () => {
    const doc = marked(`<a href="${ORIGIN}/r/person/ana">@Ana</a> <a href="${ORIGIN}/r/person/ravi">@Ravi</a>`);
    const [me, ravi] = [...doc.querySelectorAll('a')];
    expect(me?.classList.contains('aird-mention-me')).toBe(true);
    expect(ravi?.classList.contains('aird-mention-me')).toBe(false);
  });

  it('marks at most 200 links in one message', () => {
    const many = Array.from({ length: 250 }, (_, index) => `<a href="${ORIGIN}/r/list/l${index}">$$ L${index}</a>`).join(' ');
    expect(markRefs(new DOMParser().parseFromString(`<body>${many}</body>`, 'text/html'), MARKS)).toBe(200);
  });
});

describe('the frame', () => {
  it('styles the chips with the theme, hover and press included, and marks only when asked', () => {
    const html = `<p><a href="${ORIGIN}/r/list/groceries" style="${PILL_STYLE}">$$ Groceries</a></p>`;
    const withRefs = buildDocument({ html, css: '', look: LOOK, quoteLabel: '…', refs: MARKS }, ORIGIN);
    expect(withRefs).toContain('class="aird-ref"');
    expect(withRefs).toContain('a.aird-ref:hover');
    expect(withRefs).toContain('a.aird-ref:active');
    expect(withRefs).toContain('a.aird-mention-me');
    // In junk (no marks) the link stays as the sender wrote it.
    const without = buildDocument({ html, css: '', look: LOOK, quoteLabel: '…', refs: null }, ORIGIN);
    expect(without).not.toContain('class="aird-ref"');
    expect(without).toContain(PILL_STYLE);
  });

  it('keeps the pills readable in dark mode (no hex colours, the theme decides)', () => {
    const dark = buildDocument({ html: '<p>x</p>', css: '', look: { ...LOOK, dark: true }, quoteLabel: '…', refs: MARKS }, ORIGIN);
    const rule = /a\.aird-ref, a\.aird-mention \{[^}]+\}/.exec(dark)?.[0] ?? '';
    expect(rule).toContain('color-mix');
    expect(rule).not.toMatch(/#[0-9a-f]{3,6}\b/i);
  });
});

describe('naming a plain Aird link', () => {
  let refs: FakeRefs;
  beforeEach(() => {
    refs = setupFakeRefs();
  });
  afterEach(() => refs.cleanup());

  it('asks the server for its short name once, when first needed', async () => {
    const doc = marked(`<a href="${ORIGIN}/lists?id=L123">Our list</a>`);
    const anchor = doc.querySelector('a') as HTMLAnchorElement;
    expect(refs.calls).toEqual([]);
    expect(await tokenFor(anchor)).toEqual({ kind: 'list', name: 'L123-ab12' });
    expect(await tokenFor(anchor)).toEqual({ kind: 'list', name: 'L123-ab12' });
    expect(refs.calls.filter((call) => call.url === '/api/refs/names')).toEqual([{ method: 'post', url: '/api/refs/names', body: { kind: 'list', id: 'L123', title: 'Our list' } }]);
    expect(anchor.getAttribute(REF_ATTR)).toBe('list:L123-ab12');
  });

  it('has no token for a link it cannot name (it opens as a link instead)', async () => {
    refs.offline(true);
    const doc = marked(`<a href="${ORIGIN}/polls?id=P1">Poll</a>`);
    expect(await tokenFor(doc.querySelector('a') as HTMLAnchorElement)).toBeNull();
  });
});
