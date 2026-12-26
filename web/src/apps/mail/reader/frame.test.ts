import { afterEach, describe, expect, it } from 'vitest';
import { h } from 'preact';
import { cleanup, render } from '@testing-library/preact';
import { buildDocument, foldQuotes, frameCsp, MessageFrame, recolour, type FrameLook } from './frame';

const LOOK: FrameLook = { dark: false, textSize: 100, fit: true, myFont: false, mono: false };

function folded(html: string): { readonly folded: string; readonly open: string } {
  const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${html}</body></html>`, 'text/html');
  foldQuotes(doc, 'Show quoted text');
  const details = doc.querySelector('details.aird-quote');
  details?.querySelector('summary')?.remove();
  const quoted = details?.textContent ?? '';
  details?.remove();
  return { folded: quoted.replace(/\s+/g, ' ').trim(), open: (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim() };
}

afterEach(cleanup);

describe('the reading frame stays safe', () => {
  it('runs nothing and loads only proxied and inline pictures', () => {
    const csp = frameCsp('https://aird.example');
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src https://aird.example/api/mail/img/ blob: data:');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
  });

  it('sandboxes the frame without scripts and sends no referrer', () => {
    const { container } = render(h(MessageFrame, { html: '<p>Hello</p>', css: '', title: 'Message from Ana', look: LOOK, quoteLabel: 'Show quoted text' }));
    const frame = container.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('allow-same-origin allow-popups allow-popups-to-escape-sandbox');
    expect(frame?.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('srcdoc')).toContain('Content-Security-Policy');
  });

  it("keeps a message's style from closing its style element early", () => {
    const doc = buildDocument({ html: '<p>Hi</p>', css: 'p{color:red}</style><script>alert(1)</script>', look: LOOK, quoteLabel: 'q' }, 'https://aird.example');
    expect(doc).not.toContain('</style><script>');
  });
});

describe('the look', () => {
  it('drops the sender layout in reader view, keeping words and pictures', () => {
    const doc = buildDocument({ html: '<table width="600" bgcolor="#ff0"><tr><td style="font-size:30px">Big <img src="data:image/png;base64,AA" width="20" height="10"></td></tr></table>', css: '.x{color:red}', look: { ...LOOK, readerView: true }, quoteLabel: 'q' }, 'https://aird.example');
    expect(doc).not.toContain('bgcolor');
    expect(doc).not.toContain('font-size:30px');
    expect(doc).not.toContain('.x{color:red}');
    expect(doc).toContain('width="20"');
    expect(doc).toContain('max-width: 40em');
  });

  it('uses the theme colours over the message ones with my colours', () => {
    const doc = buildDocument({ html: '<p style="color:#123">Hi</p>', css: '', look: { ...LOOK, myColours: true }, quoteLabel: 'q' }, 'https://aird.example');
    expect(doc).toMatch(/body \*:not\(img\):not\(canvas\) \{ color: [^;]+ !important/);
  });

  it('sets a fixed-width font for plain text when asked', () => {
    expect(buildDocument({ html: '<div class="aird-plain">a</div>', css: '', look: { ...LOOK, mono: true }, quoteLabel: 'q' }, 'https://aird.example')).toContain('font-family: ui-monospace');
    expect(buildDocument({ html: '<div class="aird-plain">a</div>', css: '', look: LOOK, quoteLabel: 'q' }, 'https://aird.example')).not.toContain('body, body * { font-family: ui-monospace');
  });
});

describe('dark mode', () => {
  it('recolours light backgrounds dark and dark text light, keeping hues, instead of inverting', () => {
    const doc = new DOMParser().parseFromString('<!doctype html><html><body><div id="box" style="background-color: rgb(255, 240, 200); color: rgb(20, 40, 160)">Sale</div><img id="pic" style="background-color: rgb(255, 255, 255)" alt=""></body></html>', 'text/html');
    document.documentElement.replaceChildren(doc.documentElement.firstChild ?? document.createElement('head'), doc.body);
    recolour(document, window);
    const box = document.getElementById('box');
    const background = box?.style.getPropertyValue('background-color') ?? '';
    const text = box?.style.getPropertyValue('color') ?? '';
    // A dark background and light text, the same hues as before (orange stays orange, blue stays blue).
    expect(background).toMatch(/^hsl\(4[3-5] \d+% 1\d% \/ 1\)$/);
    expect(text).toMatch(/^hsl\(23[0-3] \d+% [7-9]\d% \/ 1\)$/);
    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('dark');
    expect(document.documentElement.outerHTML).not.toContain('invert');
    // Pictures keep their own colours.
    expect(document.getElementById('pic')?.style.getPropertyValue('background-color')).toBe('rgb(255, 255, 255)');
  });

  it("lies on the theme's own colour, or on the glass behind it where the theme says so", () => {
    const root = document.documentElement.style;
    const mine = () => buildDocument({ html: 'a', css: '', look: { ...LOOK, myColours: true }, quoteLabel: 'q' }, 'https://aird.example');
    root.setProperty('--color-base-100', 'rgb(20, 20, 30)');
    expect(mine()).toContain('html { background: rgb(20, 20, 30) !important; }');
    root.setProperty('--mail-paper', 'transparent');
    expect(mine()).toContain('html { background: transparent !important; }');
    root.removeProperty('--color-base-100');
    root.removeProperty('--mail-paper');
  });
});

describe('foldQuotes', () => {
  it("folds Gmail's quoted history", () => {
    const result = folded('<div dir="ltr">Sounds good.</div><br><div class="gmail_quote"><div class="gmail_attr">On Mon, Ana wrote:<br></div><blockquote class="gmail_quote">Shall we meet on Friday at noon?</blockquote></div>');
    expect(result.open).toBe('Sounds good.');
    expect(result.folded).toContain('Shall we meet on Friday');
  });

  it('folds a plain-text quote with the line that introduces it', () => {
    const result = folded('<div class="aird-plain">Thanks, see you then.<br>\n<br>\nOn Mon, 7 Dec 2026, Ana &lt;ana@example.com&gt; wrote:<br>\n<blockquote type="cite">Shall we meet on Friday at noon?<br></blockquote></div>');
    expect(result.open).toBe('Thanks, see you then.');
    expect(result.folded).toMatch(/^On Mon, 7 Dec 2026, Ana <ana@example.com> wrote: Shall we meet/);
  });

  it("folds Outlook's From/Sent block and what follows it", () => {
    const result = folded('<div class="WordSection1"><p>Approved.</p><div><div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0in 0in 0in"><p><b>From:</b> Ana<br><b>Sent:</b> Monday<br><b>Subject:</b> Budget</p></div></div><p>Please approve the budget for next year.</p></div>');
    expect(result.open).toBe('Approved.');
    expect(result.folded).toContain('Please approve the budget');
  });

  it('folds from an "Original Message" line', () => {
    const result = folded('<p>Fine by me.</p><p>-----Original Message-----</p><p>From: Ana</p><p>Can we move the call to Thursday?</p>');
    expect(result.open).toBe('Fine by me.');
    expect(result.folded).toContain('Can we move the call');
  });

  it('leaves a bare forward, a forwarded message and short quotes open', () => {
    expect(folded('<div class="gmail_quote">---------- Forwarded message ---------<br>From: Ana<br>The whole message is here.</div>').folded).toBe('');
    expect(folded('<p>FYI</p><p>---------- Forwarded message ----------</p><p>From: Ana</p><p>Details of the trip.</p>').folded).toBe('');
    expect(folded('<p>Yes</p><blockquote type="cite">ok</blockquote>').folded).toBe('');
  });

  it("doesn't take the reply's own last line for the quote's introduction", () => {
    const result = folded('<div class="aird-plain">Here are my notes:<br>\n<blockquote type="cite">The quarterly figures are attached for review.<br></blockquote></div>');
    expect(result.open).toBe('Here are my notes:');
  });
});
