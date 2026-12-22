// References as chips in the rich editor: an inline atom node. In a draft it is
// <span data-aird-ref="list:groceries-ab12" data-title="Groceries">$$ Groceries</span>,
// so another mail app opening the draft shows readable text; its plain text
// is the token ("$$groceries-ab12"), which the send turns into a link.
//
// Reading HTML back (a draft reopened after Undo send, a template) turns the
// links a sent mail has into chips again: /r/ pill links, and Outlook-style
// mentions (a mailto: link whose text starts with "@").
//
// Backspace next to a chip selects it first; a second Backspace removes it.
import { Node } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection } from '@tiptap/pm/state';
import { SIGNS, type RefKind } from '@contracts/refs';
import { refFromHref } from '@lib/refs/mail';
import { tokenText } from '@lib/refs/parse';

export const REF_NODE = 'airdRef';

export interface ChipAttrs {
  readonly kind: RefKind;
  /** The short name; '' for a mention of an address only (read back from a sent mail). */
  readonly name: string;
  readonly title: string;
  /** A person's address, for To and the mentions header. */
  readonly email: string;
  /** The item's own id (a file's path), for the questions at send. */
  readonly target: string;
}

const KINDS = new Set(Object.keys(SIGNS));

const isPersonKind = (kind: string): boolean => kind === 'person' || kind === 'contact';

/** What the chip reads as: "@Ana", "$$ Groceries", or the token when the title is unknown. */
export function chipLabel(attrs: Pick<ChipAttrs, 'kind' | 'name' | 'title'>): string {
  const title = attrs.title.trim();
  if (!title) return attrs.name ? tokenText({ kind: attrs.kind, name: attrs.name }) : SIGNS[attrs.kind];
  return isPersonKind(attrs.kind) ? `@${title}` : `${SIGNS[attrs.kind]} ${title}`;
}

/** The chip's plain text: its token, or "@Name" for an address-only mention. */
export function chipText(attrs: Pick<ChipAttrs, 'kind' | 'name' | 'title'>): string {
  if (attrs.name) return tokenText({ kind: attrs.kind, name: attrs.name });
  return `@${attrs.title.trim()}`;
}

function readSpan(el: HTMLElement): ChipAttrs | null {
  const raw = el.getAttribute('data-aird-ref') ?? '';
  const at = raw.indexOf(':');
  const kind = raw.slice(0, at);
  const name = raw.slice(at + 1);
  if (at < 1 || !KINDS.has(kind)) return null;
  const title = el.getAttribute('data-title') ?? '';
  const email = el.getAttribute('data-email') ?? '';
  if (!name && !email) return null;
  return { kind: kind as RefKind, name, title, email, target: el.getAttribute('data-target') ?? '' };
}

/** A label written by the send ("$$ Groceries", "@Ana") as its title. */
function titleOf(text: string, kind: RefKind): string {
  const sign = SIGNS[kind];
  const trimmed = text.trim();
  if (isPersonKind(kind)) return trimmed.replace(/^@/, '');
  return trimmed.startsWith(sign) ? trimmed.slice(sign.length).trim() : trimmed;
}

/** A link a sent mail had, as a chip: a /r/ link, or a mailto: whose text starts with '@'. */
export function readLink(el: HTMLElement, origin: string = globalThis.location.origin): ChipAttrs | null {
  const href = el.getAttribute('href') ?? '';
  const text = el.textContent ?? '';
  if (/^mailto:/i.test(href)) {
    if (!text.trim().startsWith('@')) return null;
    const email = decodeURIComponent(href.slice(7).split('?')[0] ?? '').trim();
    if (!email.includes('@')) return null;
    return { kind: 'contact', name: '', title: text.trim().slice(1), email, target: '' };
  }
  const found = refFromHref(href, [origin], text);
  if (!found?.token) return null;
  return { kind: found.token.kind, name: found.token.name, title: titleOf(text, found.token.kind), email: '', target: '' };
}

const attrsOf = (node: PmNode): ChipAttrs => node.attrs as ChipAttrs;

const plainAttr = (fallback = '') => ({ default: fallback, rendered: false });

export const RefNode = Node.create({
  name: REF_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return { kind: plainAttr('list'), name: plainAttr(), title: plainAttr(), email: plainAttr(), target: plainAttr() };
  },

  parseHTML() {
    return [
      { tag: 'span[data-aird-ref]', priority: 60, getAttrs: (el) => readSpan(el) ?? false },
      // Above the link mark (50): a sent mail's pill links come back as chips.
      { tag: 'a[href]', priority: 60, getAttrs: (el) => readLink(el) ?? false },
    ];
  },

  renderHTML({ node }) {
    const attrs = attrsOf(node);
    const out: Record<string, string> = { 'data-aird-ref': `${attrs.kind}:${attrs.name}`, 'data-title': attrs.title, class: 'aird-chip', 'data-kind': attrs.kind };
    if (attrs.email) out['data-email'] = attrs.email;
    if (attrs.target) out['data-target'] = attrs.target;
    return ['span', out, chipLabel(attrs)];
  },

  renderText({ node }) {
    return chipText(attrsOf(node));
  },

  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const { selection } = editor.state;
        if (!selection.empty) return false;
        const before = selection.$from.nodeBefore;
        if (before?.type.name !== REF_NODE) return false;
        const at = selection.from - before.nodeSize;
        editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, at)));
        return true;
      },
    };
  },
});

/** Every chip in a document, in order. */
export function chipsIn(doc: PmNode): ChipAttrs[] {
  const out: ChipAttrs[] = [];
  doc.descendants((node) => {
    if (node.type.name === REF_NODE) out.push(attrsOf(node));
    return true;
  });
  return out;
}
