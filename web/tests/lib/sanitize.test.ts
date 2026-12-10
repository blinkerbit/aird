// @vitest-environment jsdom
// lib/sanitize: the plan's DOMPurify set (CSS url(), srcset, <base>, meta
// refresh, SVG <image>) and the rest of what mail and invites throw at it.
// jsdom, not happy-dom: DOMPurify reads node names through Node.prototype,
// where happy-dom answers '' for elements, and jsdom parses HTML to the spec.
import { render } from '@testing-library/preact';
import { h } from 'preact';
import { describe, expect, it } from 'vitest';
import { RichText } from '@kit/rich-text';
import { canonicalUrl, createFrameSanitizer, richText } from '@lib/sanitize';
import type { UrlUse } from '@lib/sanitize';
import { cleanDeclarations, cleanStyleSheet, unescapeCss } from '@lib/sanitize/css';

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

/** Every attribute in the document as name=value, for "nothing like this survived" checks. */
function attributes(doc: Document | DocumentFragment): string[] {
  return [...doc.querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => `${el.localName}[${a.name}=${a.value}]`));
}

const proxy = (value: string, use: UrlUse): string | null => {
  if (use.kind === 'link') return value;
  if (use.kind === 'font') return null;
  if (value.startsWith('cid:')) return 'data:image/png;base64,AAAA';
  return `/api/mail/img/${encodeURIComponent(value)}`;
};

describe('createFrameSanitizer', () => {
  const plain = createFrameSanitizer();

  it('returns a whole document and keeps the head styles and formatting', () => {
    const out = plain.document('<html><head><style>p{color:red}</style></head><body bgcolor="#fff"><p class="x" align="center"><b>Hi</b></p></body></html>');
    const doc = parse(out);
    expect(out.startsWith('<html>')).toBe(true);
    expect(doc.head.querySelector('style')?.textContent).toBe('p{color:red}');
    expect(doc.body.getAttribute('bgcolor')).toBe('#fff');
    expect(doc.querySelector('p.x[align=center] b')?.textContent).toBe('Hi');
  });

  it('drops scripts, handlers, frames, forms, meta refresh, <base>, <link>, media, SVG and MathML', () => {
    const out = plain.document(
      [
        '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
        '<base href="https://evil.example/">',
        '<link rel="stylesheet" href="https://evil.example/a.css">',
        '<script>alert(1)</script><img src=x onerror="alert(1)">',
        '<iframe src="https://evil.example/"></iframe><object data="x"></object><embed src="x">',
        '<form action="https://evil.example/"><input name="password"><button formaction="x">Go</button></form>',
        '<svg><image href="https://evil.example/p.png"/><use href="https://evil.example/s.svg#a"/></svg>',
        '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
        '<video poster="https://evil.example/p.png"><source src="x"></video><audio src="x"></audio>',
        '<noscript><p>shown when scripts are off</p></noscript><template><img src=x></template>',
        '<div onclick="alert(1)" onmouseover="alert(1)">text</div>',
      ].join(''),
    );
    const doc = parse(out);
    for (const tag of ['meta', 'base', 'link', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'svg', 'image', 'use', 'math', 'video', 'audio', 'source', 'noscript', 'template']) {
      expect(doc.querySelector(tag), tag).toBeNull();
    }
    expect(attributes(doc).filter((a) => /\[on|evil|javascript/i.test(a))).toEqual([]);
    expect(doc.body.textContent).toContain('text');
    expect(doc.body.textContent).toContain('Go'); // a dropped button keeps its words
  });

  it('keeps links to http(s), mailto: and tel:, opening apart, and fragments in place', () => {
    const doc = parse(
      plain.document(
        [
          '<a href="https://example.com/a" target="_self" rel="opener">web</a>',
          '<a href="mailto:ana@example.com">mail</a><a href="tel:+911234">call</a>',
          '<a href="#part2" target="_blank">jump</a>',
        ].join(''),
      ),
    );
    const links = [...doc.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')]);
    expect(links).toEqual([
      ['https://example.com/a', '_blank', 'noopener noreferrer'],
      ['mailto:ana@example.com', '_blank', 'noopener noreferrer'],
      ['tel:+911234', '_blank', 'noopener noreferrer'],
      ['#part2', null, null],
    ]);
  });

  it('drops links that run code, point into this site or hide their scheme', () => {
    const hrefs = [
      'javascript:alert(1)',
      ' JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'javascript&colon;alert(1)',
      '&#106;avascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      '/logout',
      '//evil.example/x',
      '/\\evil.example/x',
      'relative/path',
      'file:///etc/passwd',
    ];
    const doc = parse(plain.document(hrefs.map((href) => `<a href="${href.replace(/"/g, '&quot;')}">x</a>`).join('')));
    expect([...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(hrefs.map(() => null));
  });

  it('loads no image or font without a url() rule: img src, srcset, background= and CSS url() (the plan set)', () => {
    const doc = parse(
      plain.document(
        [
          '<style>body{background:url(https://evil.example/a.png)} @font-face{font-family:x;src:url(https://evil.example/f.woff)}</style>',
          '<img src="https://evil.example/t.gif" srcset="https://evil.example/2x.gif 2x" alt="pic">',
          '<table background="https://evil.example/b.png"><tr><td style="background-image:url(\'https://evil.example/c.png\')">x</td></tr></table>',
        ].join(''),
      ),
    );
    const html = doc.documentElement.outerHTML;
    expect(html).not.toContain('evil.example');
    expect(doc.querySelector('img')?.getAttribute('alt')).toBe('pic');
    expect(doc.querySelector('td')?.getAttribute('style')).toBe('background-image:none');
  });

  it('sends every URL through the url() rule and keeps only what it may return', () => {
    const seen: Array<[string, UrlUse]> = [];
    const clean = createFrameSanitizer({
      url: (value, use) => {
        seen.push([value, use]);
        return proxy(value, use);
      },
    });
    const doc = parse(
      clean.document(
        [
          '<style>p{background:url("https://ex.example/a.png")}@font-face{src:url(https://ex.example/f.woff)}</style>',
          '<p style="background:url(https://ex.example/b.png) no-repeat">x</p>',
          '<img src="cid:logo@x"><img src="https://ex.example/c.png">',
          '<td background="https://ex.example/d.png"></td><a href="https://ex.example/">go</a>',
        ].join(''),
      ),
    );
    expect(seen.map(([value, use]) => `${use.kind} ${use.element}[${use.attribute}] ${value}`)).toEqual([
      'image style[] https://ex.example/a.png',
      'font style[] https://ex.example/f.woff',
      'image p[style] https://ex.example/b.png',
      'image img[src] cid:logo@x',
      'image img[src] https://ex.example/c.png',
      'link a[href] https://ex.example/',
    ]);
    expect(doc.head.querySelector('style')?.textContent).toBe(
      'p{background:url("/api/mail/img/https%3A%2F%2Fex.example%2Fa.png")}@font-face{src:none}',
    );
    expect(doc.querySelector('p')?.getAttribute('style')).toBe('background:url("/api/mail/img/https%3A%2F%2Fex.example%2Fb.png") no-repeat');
    expect([...doc.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      'data:image/png;base64,AAAA',
      '/api/mail/img/https%3A%2F%2Fex.example%2Fc.png',
    ]);
  });

  it('checks again what the url() rule returns', () => {
    const careless = createFrameSanitizer({
      url: (_value, use) => {
        if (use.kind === 'link') return 'javascript:alert(1)';
        if (use.attribute === 'src') return 'https://elsewhere.example/x.png';
        return 'data:image/svg+xml,<svg/>';
      },
    });
    const doc = parse(careless.document('<a href="https://ex.example/">go</a><img src="https://ex.example/x.png"><p style="background:url(https://ex.example/y.png)">p</p>'));
    expect(doc.querySelector('a')?.hasAttribute('href')).toBe(false);
    expect(doc.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(doc.querySelector('p')?.getAttribute('style')).toBe('background:none');
  });

  it("keeps each sanitizer's rules to itself", () => {
    const proxied = createFrameSanitizer({ url: proxy });
    const input = '<img src="https://ex.example/x.png">';
    expect(parse(proxied.document(input)).querySelector('img')?.getAttribute('src')).toBe('/api/mail/img/https%3A%2F%2Fex.example%2Fx.png');
    expect(parse(plain.document(input)).querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(richText(input).querySelector('img')).toBeNull();
    expect(parse(proxied.document(input)).querySelector('img')?.getAttribute('src')).toBe('/api/mail/img/https%3A%2F%2Fex.example%2Fx.png');
  });

  it('survives the known mutation tricks', () => {
    const payloads = [
      '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
      '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
      '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
      '<style><style/><img src=x onerror=alert(1)>',
      '<a href="https://ex.example/" style="x:\\3c /style\\3e \\3c img src=x onerror=alert(1)\\3e ">y</a>',
      '<style>p{content:"\\3c /style\\3e \\3c img src=x onerror=alert(1)\\3e "}</style>',
    ];
    for (const payload of payloads) {
      const out = plain.document(payload);
      const doc = parse(out);
      expect(attributes(doc).filter((a) => /\[on/i.test(a)), payload).toEqual([]);
      expect(doc.querySelectorAll('img[src="x"], img[src="1"]').length, payload).toBe(0);
    }
  });
});

describe('CSS', () => {
  const keep = (url: string) => `/p/${url}`;

  it('decodes escapes the way the tokenizer does', () => {
    expect(unescapeCss('\\75 rl(\\61)')).toBe('url(a)');
    expect(unescapeCss('\\000075rl')).toBe('url');
    expect(unescapeCss('a\\\nb')).toBe('ab');
    expect(unescapeCss('\\0 x\\110000 \\d800 ')).toBe('\uFFFDx\uFFFD\uFFFD');
    expect(unescapeCss('\\"q\\')).toBe('"q\uFFFD');
  });

  it('finds URLs however they are written', () => {
    const found: string[] = [];
    const record = (url: string) => {
      found.push(url);
      return null;
    };
    const out = cleanStyleSheet(
      [
        'a{background:\\75 rl(https://a.example/1)}',
        'b{background:URL( "https://a.example/2" )}',
        "c{background:u\\rl('https://a.example/3')}",
        'd{background:image-set("https://a.example/4" 1x)}',
        'e{background:-webkit-image-set(url(https://a.example/5) 1x)}',
        'f{--bg:url(https://a.example/6);background:var(--bg)}',
        '@import url(https://a.example/7.css);@import "https://a.example/8.css";',
        'g{cursor:url(https://a.example/9),auto}',
        'h{background:u/**/rl(https://a.example/10)}',
      ].join('\n'),
      record,
    );
    expect(found).toEqual(['https://a.example/1', 'https://a.example/2', 'https://a.example/3', 'https://a.example/6', 'https://a.example/9']);
    // A comment splits u/**/rl( into two tokens for the browser too: rl() loads nothing.
    expect(out.split('a.example')).toHaveLength(2);
    expect(out).toContain('rl(https://a.example/10)');
    expect(out).toContain('background:u rl(');
    expect(out).not.toMatch(/@import/i);
  });

  it('can not close its <style> element or start an escape', () => {
    const out = cleanStyleSheet('p{content:"\\3c /style\\3e \\\\75 rl(x)"}', keep);
    expect(out).not.toContain('<');
    expect(out).toBe('p{content:"\\3c /style>\\5c 75 rl(x)"}');
  });

  it('writes the URL it was given back as a CSS string', () => {
    expect(cleanDeclarations('background:url(x)', () => '/p/"\\\n<')).toBe('background:url("/p/\\22 \\5c \\a \\3c ")');
  });
});

describe('richText', () => {
  const html = (fragment: DocumentFragment) => {
    const box = document.createElement('div');
    box.append(fragment);
    return box.innerHTML;
  };

  it('keeps formatting, lists, tables and links', () => {
    expect(html(richText('<p><b>Agenda</b></p><ul><li>One</li></ul><table><tr><td colspan="2">x</td></tr></table>'))).toBe(
      '<p><b>Agenda</b></p><ul><li>One</li></ul><table><tbody><tr><td colspan="2">x</td></tr></tbody></table>',
    );
    expect(html(richText('<a href="https://meet.example/j/1" target="_self">Join</a>'))).toBe(
      '<a href="https://meet.example/j/1" target="_blank" rel="noopener noreferrer">Join</a>',
    );
  });

  it('drops images, styles, classes, ids, data and aria attributes, fragments and scripts', () => {
    const out = html(
      richText(
        '<style>*{display:none}</style><div class="fixed inset-0 z-50" id="app" style="position:fixed" data-x="1" aria-hidden="true">' +
          '<img src="https://t.example/p.gif">text <a href="#app">here</a> <a href="/admin">there</a><script>alert(1)</script></div>',
      ),
    );
    expect(out).toBe('<div>text <a>here</a> <a>there</a></div>');
  });
});

describe('canonicalUrl', () => {
  it('trims and drops tabs and newlines, like the browser', () => {
    expect(canonicalUrl(' \u0001ja\tva\nscript:x \u0000')).toBe('javascript:x');
    expect(canonicalUrl('https://a.example/a b')).toBe('https://a.example/a b');
  });
});

describe('RichText', () => {
  it('shows cleaned rich text and follows changes', () => {
    const view = render(h(RichText, { html: '<b>Hi</b><img src="https://t.example/p.gif">', class: 'text-sm' }));
    const box = view.container.querySelector('.kit-rich-text');
    expect(box?.className).toBe('kit-rich-text text-sm');
    expect(box?.innerHTML).toBe('<b>Hi</b>');
    view.rerender(h(RichText, { html: '<i>Bye</i>' }));
    expect(view.container.querySelector('.kit-rich-text')?.innerHTML).toBe('<i>Bye</i>');
  });
});
