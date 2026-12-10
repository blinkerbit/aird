// CSS from untrusted HTML (mail, invites). Every URL it names goes through the
// caller, which may swap it (an image proxy, an attachment) or drop it; @import
// and image-set() go; and the result can't close its <style> element early.
//
// The text is unescaped first, and what comes out is exactly what was searched
// (with \ and < escaped again), so no CSS escape or comment can hide a URL from
// the search. The search ignores strings: a url( inside a string is treated as
// a URL too, which is safe and only matters for odd CSS.

export type CssUrlKind = 'image' | 'font';
/** Return the URL to use (already checked by the caller), or null to drop it. */
export type CssUrl = (url: string, kind: CssUrlKind) => string | null;

const ESCAPE = /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\r\n\f])|([\s\S])|$)/g;

/** CSS escapes, decoded as the CSS tokenizer does. */
export function unescapeCss(text: string): string {
  return text
    .replace(ESCAPE, (_match, hex: string | undefined, newline: string | undefined, char: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
        return String.fromCodePoint(valid ? code : 0xfffd);
      }
      if (newline !== undefined) return '';
      return char ?? '�';
    })
    .replace(/\0/g, '�');
}

/** Characters that may not appear raw in the output: \ would start an escape, < could close <style>. */
function escapeOut(text: string): string {
  return text.replace(/\\/g, '\\5c ').replace(/</g, '\\3c ');
}

const hexEscape = (char: string): string => `\\${char.charCodeAt(0).toString(16)} `;

/** A URL as a CSS string. */
function cssString(url: string): string {
  return `"${url.replace(/["\\\n\r\f<]/g, hexEscape)}"`;
}

/** Where the url( starting at *start* ends, and the URL it names. */
function readUrl(text: string, start: number): { end: number; value: string } {
  let i = start;
  while (/\s/.test(text[i] ?? '')) i += 1;
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, i + 1);
    const value = close < 0 ? text.slice(i + 1) : text.slice(i + 1, close);
    const paren = close < 0 ? -1 : text.indexOf(')', close + 1);
    return { end: paren < 0 ? text.length : paren + 1, value };
  }
  const paren = text.indexOf(')', i);
  return { end: paren < 0 ? text.length : paren + 1, value: text.slice(i, paren < 0 ? text.length : paren).trim() };
}

/** Where the function whose ( is just before *start* ends: its matching ), or the end. */
function closeParen(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && --depth === 0) return i + 1;
  }
  return text.length;
}

/** [start, end) ranges of @font-face blocks, braces counted without regard to strings. */
function fontFaceBlocks(text: string): Array<[number, number]> {
  const blocks: Array<[number, number]> = [];
  const at = /@font-face\b/gi;
  for (let match = at.exec(text); match; match = at.exec(text)) {
    const open = text.indexOf('{', match.index);
    if (open < 0) break;
    let depth = 0;
    let end = text.length;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    blocks.push([match.index, end]);
    at.lastIndex = end;
  }
  return blocks;
}

/** Functions that load what they name: url(), and image-set() / src() / image(), which also take bare strings. */
const LOADER = /url\(|(?:-webkit-)?image-set\(|\bsrc\(|\bimage\(/;

function rewrite(text: string, url: CssUrl): string {
  const fonts = fontFaceBlocks(text);
  const kindAt = (index: number): CssUrlKind => (fonts.some(([from, to]) => index >= from && index < to) ? 'font' : 'image');
  const loader = new RegExp(LOADER.source, 'gi');
  let out = '';
  let last = 0;
  for (let match = loader.exec(text); match; match = loader.exec(text)) {
    const after = match.index + match[0].length;
    let end: number;
    let replacement = 'none';
    if (match[0].toLowerCase() === 'url(') {
      const found = readUrl(text, after);
      end = found.end;
      const swapped = found.value ? url(found.value, kindAt(match.index)) : null;
      if (swapped) replacement = `url(${cssString(swapped)})`;
    } else {
      end = closeParen(text, after);
    }
    out += escapeOut(text.slice(last, match.index)) + replacement;
    last = end;
    loader.lastIndex = end;
  }
  return out + escapeOut(text.slice(last));
}

/** Comments become a space, as the tokenizer treats them. */
const COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/g;
/** @import, up to its ; (a ; inside its string ends it early; what is left can't load anything). */
const IMPORT = /@import\b[^;]*(?:;|$)/gi;

/** A <style> element's text. */
export function cleanStyleSheet(css: string, url: CssUrl): string {
  return rewrite(unescapeCss(css).replace(COMMENT, ' ').replace(IMPORT, ''), url);
}

/** A style attribute's declarations; every URL in them is an image. */
export function cleanDeclarations(css: string, url: CssUrl): string {
  return rewrite(unescapeCss(css).replace(COMMENT, ' '), (value) => url(value, 'image')).trim();
}
