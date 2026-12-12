// What a paste into a rich-text editor (Mail's, Chat's) turns into. Plain text whose lines start with
// bullets or numbers becomes lists; Excel and Word copies carry their styling
// in a <style> block keyed by class names, which is folded into each
// element's own style (the editor reads only inline styles), and a cell's text
// styling moves onto its text so bold and colours survive.

const BULLETS = new Set(['-', '*', '•', '·', '–', '◦', '▪']);
const NUMBERED = /^\d{1,3}[.)]/;
const SPACE = /\s/;

const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

type Line = { readonly kind: 'ul' | 'ol' | 'p'; readonly text: string };

/** The text after a list marker ("- ", "2. "), when the line starts with one and a space follows. */
function afterMarker(line: string, length: number): string | null {
  return length > 0 && SPACE.test(line.charAt(length)) ? line.slice(length).trimStart() : null;
}

function lineOf(raw: string): Line {
  const line = raw.trimStart();
  const bullet = afterMarker(line, BULLETS.has(line.charAt(0)) ? 1 : 0);
  if (bullet !== null) return { kind: 'ul', text: bullet };
  const number = afterMarker(line, NUMBERED.exec(line)?.[0].length ?? 0);
  if (number !== null) return { kind: 'ol', text: number };
  return { kind: 'p', text: raw };
}

/**
 * Pasted plain text as HTML, with runs of bulleted or numbered lines as lists;
 * null when fewer than two lines look like list items (a normal paste).
 */
export function listsFromText(text: string): string | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(lineOf);
  if (lines.filter((line) => line.kind !== 'p').length < 2) return null;
  const out: string[] = [];
  let open: 'ul' | 'ol' | null = null;
  for (const line of lines) {
    if (line.kind !== open && open) {
      out.push(`</${open}>`);
      open = null;
    }
    if (line.kind === 'p') {
      out.push(`<p>${escape(line.text)}</p>`);
      continue;
    }
    if (!open) {
      out.push(`<${line.kind}>`);
      open = line.kind;
    }
    out.push(`<li><p>${escape(line.text)}</p></li>`);
  }
  if (open) out.push(`</${open}>`);
  return out.join('');
}

/**
 * Pictures pasted on their own (a screenshot). None when the paste has HTML
 * too: Excel and Word copies carry a picture of what was copied as well as its
 * HTML, and the HTML (the table, the text) is what was meant.
 */
export function pastedImages(data: DataTransfer | null): File[] {
  if (!data || data.getData('text/html').trim()) return [];
  return [...data.files].filter((file) => file.type.startsWith('image/'));
}

/** Plain text with list markers, as lists; null for anything else (an HTML paste keeps its own lists). */
export function pastedLists(data: DataTransfer | null): string | null {
  return data && !data.getData('text/html').trim() ? listsFromText(data.getData('text/plain')) : null;
}

/** Styling worth keeping from Office: colours, weight, slant, lines, alignment, font, borders. */
const KEPT = /^(?:color|background|background-color|font-weight|font-style|text-decoration|text-align|vertical-align|font-family|font-size|border(?:-(?:top|right|bottom|left))?)$/;
/** What a cell's text takes from the cell. */
const TEXT_STYLE = /^(?:color|font-weight|font-style|text-decoration|font-family|font-size)$/;

function declarations(block: string): [string, string][] {
  return block
    .split(';')
    .map((item) => {
      const at = item.indexOf(':');
      return [item.slice(0, at).trim().toLowerCase(), item.slice(at + 1).trim()] as [string, string];
    })
    .filter(([name, value]) => name && value && KEPT.test(name) && !/mso-|windowtext/i.test(value));
}

/** `.xl65 { … }`, `td.xl65 { … }`, `p.MsoNormal, li.MsoNormal { … }`: class rules only. */
function classRules(css: string): { selector: string; style: string }[] {
  const rules: { selector: string; style: string }[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--|-->/g, '');
  // Each "selectors { declarations" before a "}"; rules inside @media count too.
  for (const part of clean.split('}')) {
    const open = part.lastIndexOf('{');
    if (open < 0) continue;
    const head = part.slice(0, open);
    const selectors = head.slice(head.lastIndexOf('{') + 1);
    const style = declarations(part.slice(open + 1))
      .map(([name, value]) => `${name}:${value}`)
      .join(';');
    if (!style || selectors.includes('@')) continue;
    for (const selector of selectors.split(',').map((item) => item.trim())) {
      if (/^[a-z]*\.[\w-]+$/i.test(selector)) rules.push({ selector, style });
    }
  }
  return rules;
}

/** Each class rule's style onto the elements it matches; the element's own style wins. */
function applyRules(doc: Document, rules: readonly { selector: string; style: string }[]): void {
  for (const rule of rules) {
    let found: NodeListOf<Element>;
    try {
      found = doc.body.querySelectorAll(rule.selector);
    } catch {
      continue;
    }
    for (const el of found) el.setAttribute('style', `${rule.style};${el.getAttribute('style') ?? ''}`);
  }
}

/** A cell's text styling (bold, colour, font) onto its text, which is what the editor keeps. */
function styleCellText(doc: Document): void {
  for (const cell of doc.body.querySelectorAll('td[style], th[style]')) {
    const text = declarations(cell.getAttribute('style') ?? '')
      .filter(([name]) => TEXT_STYLE.test(name))
      .map(([name, value]) => `${name}:${value}`)
      .join(';');
    if (!text) continue;
    // Word puts paragraphs in cells: style the text inside each one.
    const blocks = [...cell.children].filter((child) => /^(?:P|DIV|H[1-6]|LI)$/.test(child.tagName));
    for (const target of blocks.length ? blocks : [cell]) {
      if (!target.childNodes.length) continue;
      const span = doc.createElement('span');
      span.setAttribute('style', text);
      span.append(...target.childNodes);
      target.append(span);
    }
  }
}

/**
 * Pasted HTML with Office's class styling folded into each element, and each
 * cell's text styling moved onto its text (Excel, Word, Google Sheets).
 * Unchanged when there's none.
 */
export function inlineOfficeStyles(html: string): string {
  const styled = /<style[\s>]/i.test(html);
  const cells = /<t[dh]\b[^>]*\bstyle=/i.test(html);
  if ((!styled && !cells) || typeof DOMParser === 'undefined') return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rules = [...doc.querySelectorAll('style')].flatMap((style) => classRules(style.textContent ?? ''));
  if (!rules.length && !cells) return html;
  applyRules(doc, rules);
  styleCellText(doc);
  return doc.body.innerHTML;
}
