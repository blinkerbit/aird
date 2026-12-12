// The composer's document and the wire body. What is on screen is what is
// sent: a message with no formatting goes as plain text (as typed), anything
// else as the chat HTML subset (strong, em, u, s, code, a, br, ul/ol/li and
// tables, no attributes but a link's href). No Markdown: an asterisk is an
// asterisk.
import { isFormatted, tidyLines } from '../../data/format';

/** A node of the editor's document (TipTap JSON), as far as the wire needs it. */
export interface DocNode {
  readonly type?: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: readonly { readonly type: string; readonly attrs?: Readonly<Record<string, unknown>> }[];
  readonly content?: readonly DocNode[];
}

const SAFE_HREF = /^(?:https?:|mailto:)/i;
const MARK_ORDER = ['link', 'bold', 'italic', 'underline', 'strike', 'code'] as const;
const MARK_TAG: Readonly<Record<string, string>> = { link: 'a', bold: 'strong', italic: 'em', underline: 'u', strike: 's', code: 'code' };
const NBSP = / /g;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

interface OpenMark {
  readonly key: string;
  readonly open: string;
  readonly close: string;
}

function marksOf(node: DocNode): OpenMark[] {
  const out: OpenMark[] = [];
  for (const name of MARK_ORDER) {
    const mark = node.marks?.find((m) => m.type === name);
    if (!mark) continue;
    const tag = MARK_TAG[name]!;
    if (name === 'link') {
      const href = typeof mark.attrs?.['href'] === 'string' ? mark.attrs['href'] : '';
      if (!SAFE_HREF.test(href)) continue;
      out.push({ key: `a:${href}`, open: `<a href="${escapeAttr(href)}">`, close: '</a>' });
    } else {
      out.push({ key: tag, open: `<${tag}>`, close: `</${tag}>` });
    }
  }
  return out;
}

/** Text and line breaks with their marks, nested as little as possible. */
function inlineHtml(nodes: readonly DocNode[] | undefined): string {
  let html = '';
  const stack: OpenMark[] = [];
  for (const node of nodes ?? []) {
    if (node.type === 'hardBreak') {
      html += '<br>';
      continue;
    }
    if (node.type !== 'text' || !node.text) continue;
    const want = marksOf(node);
    let keep = 0;
    while (keep < stack.length && keep < want.length && stack[keep]!.key === want[keep]!.key) keep += 1;
    while (stack.length > keep) html += stack.pop()!.close;
    for (const mark of want.slice(keep)) {
      html += mark.open;
      stack.push(mark);
    }
    html += escapeHtml(node.text.replace(NBSP, ' '));
  }
  while (stack.length) html += stack.pop()!.close;
  return html;
}

function cellHtml(cell: DocNode): string {
  const tag = cell.type === 'tableHeader' ? 'th' : 'td';
  return `<${tag}>${blocksHtml(cell.content)}</${tag}>`;
}

function rowHtml(row: DocNode): string {
  return `<tr>${(row.content ?? []).map(cellHtml).join('')}</tr>`;
}

function tableHtml(table: DocNode): string {
  const rows = table.content ?? [];
  let head = 0;
  while (head < rows.length && (rows[head]!.content ?? []).length > 0 && (rows[head]!.content ?? []).every((cell) => cell.type === 'tableHeader')) head += 1;
  // A table that is all headers has no body: keep its rows in the body.
  if (head === rows.length) head = 0;
  const thead = head ? `<thead>${rows.slice(0, head).map(rowHtml).join('')}</thead>` : '';
  return `<table>${thead}<tbody>${rows.slice(head).map(rowHtml).join('')}</tbody></table>`;
}

function itemsHtml(list: DocNode): string {
  return (list.content ?? []).map((item) => '<li>' + blocksHtml(item.content) + '</li>').join('');
}

function blockHtml(node: DocNode): string {
  switch (node.type) {
    case 'bulletList':
      return `<ul>${itemsHtml(node)}</ul>`;
    case 'orderedList':
      return `<ol>${itemsHtml(node)}</ol>`;
    case 'table':
      return tableHtml(node);
    default:
      return blocksHtml(node.content);
  }
}

function isParagraph(node: DocNode): boolean {
  return node.type === 'paragraph' || node.type === 'heading';
}

/** Paragraphs become lines joined by <br>; lists and tables sit between them. */
function blocksHtml(nodes: readonly DocNode[] | undefined): string {
  let html = '';
  let afterLine = false;
  for (const node of nodes ?? []) {
    if (isParagraph(node)) {
      if (afterLine) html += '<br>';
      html += inlineHtml(node.content);
      afterLine = true;
    } else {
      html += blockHtml(node);
      afterLine = false;
    }
  }
  return html;
}

function isEmptyLine(node: DocNode): boolean {
  return node.type === 'paragraph' && !(node.content ?? []).some((kid) => kid.type === 'hardBreak' || (kid.text ?? '').trim());
}

function isPlainDoc(nodes: readonly DocNode[]): boolean {
  return nodes.every((node) => node.type === 'paragraph' && (node.content ?? []).every((kid) => kid.type === 'hardBreak' || (kid.type === 'text' && !kid.marks?.length)));
}

/** The wire body for the editor's document: plain text when nothing is formatted. */
export function wireFromDoc(doc: DocNode): string {
  const nodes = [...(doc.content ?? [])];
  while (nodes.length && isEmptyLine(nodes[0]!)) nodes.shift();
  while (nodes.length && isEmptyLine(nodes.at(-1)!)) nodes.pop();
  if (!nodes.length) return '';
  if (isPlainDoc(nodes)) {
    const lines = nodes.map((node) => (node.content ?? []).map((kid) => (kid.type === 'hardBreak' ? '\n' : (kid.text ?? ''))).join(''));
    const text = tidyLines(lines.join('\n').replace(NBSP, ' '));
    if (!text.trim()) return '';
    // Text that reads like a tag ("use <b> here") goes escaped, so nobody sees it as formatting.
    return isFormatted(text) ? escapeHtml(text).replace(/\n/g, '<br>') : text;
  }
  return blocksHtml(nodes).replace(/(?:<br>)+$/, '');
}

/** Plain text as lines of HTML (each line a paragraph). */
function plainParagraphs(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
}

/** What the editor should show for a wire body (or a body being edited). */
export function editorHtml(body: string): string {
  const raw = String(body ?? '');
  if (!raw) return '';
  return isFormatted(raw) ? raw : plainParagraphs(raw);
}

function asHtml(body: string): string {
  return isFormatted(body) ? body : escapeHtml(body).replace(/\r\n?|\n/g, '<br>');
}

/** Two bodies one after the other (a failed send put back before what's typed since). */
export function joinWire(first: string, second: string): string {
  if (!first) return second;
  if (!second) return first;
  if (!isFormatted(first) && !isFormatted(second)) return `${first}\n${second}`;
  return `${asHtml(first)}<br>${asHtml(second)}`;
}
