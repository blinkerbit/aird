// The chat composer's rich-text editor (TipTap), loaded with import() when a
// composer opens, so the chat section's first load never carries it. It
// writes what you see: bold, italic, underline, strikethrough, inline code,
// links, lists and tables; no Markdown (typing * or ** stays text). Excel,
// Word and Google Sheets copies paste as tables.
import { Editor } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { inlineOfficeStyles } from '@lib/richtext/paste';
import { editorHtml, wireFromDoc, type DocNode } from './wire';

export type ChatMark = 'bold' | 'italic' | 'underline' | 'strike' | 'code';
export type ChatTableAction = 'addRowAfter' | 'addColumnAfter' | 'deleteRow' | 'deleteColumn' | 'deleteTable';

/** What the selection has on, for the format bar's pressed buttons. */
export interface ChatFormats {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly bullet: boolean;
  readonly ordered: boolean;
  readonly link: boolean;
  readonly table: boolean;
}



export interface ChatEditorOptions {
  readonly element: HTMLElement;
  readonly body: string;
  readonly label: string;
  readonly placeholder: string | (() => string);
  /** The document changed (typing, formatting, paste). */
  readonly onChange: () => void;
  /** The document or the selection changed. */
  readonly onState: () => void;
  /** A key, before the editor acts on it: true when the composer used it. */
  readonly onKey: (event: KeyboardEvent) => boolean;
  /** A paste, before the editor reads it: true when the composer took it (files). */
  readonly onPaste: (event: ClipboardEvent) => boolean;
  /** A drop, before the editor reads it: true when the composer took it. */
  readonly onDrop: (event: DragEvent) => boolean;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
}

/** The word at the caret, as editor positions. */
export interface CaretWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

/** The caret's block as text, for reading what is being typed (references). */
export interface CaretText {
  /** The block's text, one character per editor position (line breaks and other leaves are one each). */
  readonly text: string;
  /** The caret, as an index into text. */
  readonly caret: number;
  /** The editor position of text's first character: index i is position base + i. */
  readonly base: number;
  /** The caret is in inline code (no references there). */
  readonly inCode: boolean;
}

export interface ChatEditor {
  readonly dom: HTMLElement;
  /** The field's name changed (a group's title opened): its aria-label and the placeholder shown follow. */
  relabel(label: string): void;
  /** The wire body (plain text when nothing is formatted). */
  wire(): string;
  setWire(body: string): void;
  focus(where?: 'end' | null): void;
  /** Text at the caret (lines become line breaks). */
  insertText(text: string): void;
  toggle(mark: ChatMark): void;
  list(kind: 'bullet' | 'ordered'): void;
  /** Link the selection, or insert the address as a link; null removes the link at the caret. */
  link(href: string | null): void;
  table(): void;
  tableAction(action: ChatTableAction): void;
  formats(): ChatFormats;
  /** Whether the caret is in a list item (Enter makes a new item there). */
  inList(): boolean;
  /** Whether the caret is in a table cell. */
  inTable(): boolean;
  word(): CaretWord | null;
  /** The caret's block and where the caret is in it; null with a selection. */
  caretText(): CaretText | null;
  /** Where a position is on screen (suggestions open there). */
  rectAt(pos: number): DOMRect | null;
  replace(start: number, end: number, text: string): void;
  destroy(): void;
}

const SAFE_LINK = /^(?:https?:|mailto:)/i;
const SPACE = /\s/;

function inlineNodes(text: string): DocNode[] {
  const out: DocNode[] = [];
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .forEach((line, at) => {
      if (at) out.push({ type: 'hardBreak' });
      if (line) out.push({ type: 'text', text: line });
    });
  return out;
}

export function createChatEditor(options: ChatEditorOptions): ChatEditor {
  /** True while a body is being loaded (not typed): no suggestions for it. */
  let loading = false;
  const editor = new Editor({
    element: options.element,
    content: editorHtml(options.body),
    enableInputRules: false,
    enablePasteRules: false,
    extensions: [
      StarterKit.configure({
        heading: false,
        blockquote: false,
        codeBlock: false,
        horizontalRule: false,
        link: { openOnClick: false, autolink: false, linkOnPaste: true, defaultProtocol: 'https', isAllowedUri: (url) => SAFE_LINK.test(url) },
      }),
      TableKit.configure({ table: { resizable: false } }),
      Placeholder.configure({ placeholder: options.placeholder }),
    ],
    editorProps: {
      attributes: {
        class: 'chat-editor',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': options.label,
        'aria-autocomplete': 'list',
        dir: 'auto',
        spellcheck: 'true',
      },
      handleKeyDown: (_view, event) => options.onKey(event),
      handlePaste: (_view, event) => {
        if (options.onPaste(event)) return true;
        const data = event.clipboardData;
        if (data && !data.getData('text/html').trim()) {
          const text = data.getData('text/plain');
          if (!text) return false;
          api.insertText(text);
          return true;
        }
        return false;
      },
      // Column widths are of no use here, and a stray <col> first would make the paste read as one.
      transformPastedHTML: (html) => inlineOfficeStyles(html).replace(/<\/?col(?:group)?\b[^>]*>/gi, ''),
      handleDrop: (_view, event) => options.onDrop(event),
    },
    onUpdate: () => options.onChange(),
    // Every transaction, so a style turned on with nothing selected shows on its button at once.
    onTransaction: () => {
      if (!loading) options.onState();
    },
    onFocus: () => options.onFocus?.(),
    onBlur: () => options.onBlur?.(),
  });

  const chain = () => editor.chain().focus();

  const api: ChatEditor = {
    dom: editor.view.dom,
    relabel: (label) => {
      editor.view.dom.setAttribute('aria-label', label);
      // The placeholder is drawn per transaction: an empty one draws it again with the new name.
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
    },
    wire: () => wireFromDoc(editor.getJSON() as DocNode),
    setWire: (body) => {
      loading = true;
      try {
        editor.commands.setContent(editorHtml(body), { emitUpdate: false });
      } finally {
        loading = false;
      }
    },
    focus: (where = null) => {
      editor.commands.focus(where);
    },
    insertText: (text) => {
      const nodes = inlineNodes(text);
      if (!nodes.length) return;
      if (nodes.length === 1) chain().insertContent(text.replace(/\r\n?|\n/g, '')).run();
      else chain().insertContent(nodes).run();
    },
    toggle: (mark) => {
      const run: Record<ChatMark, () => boolean> = {
        bold: () => chain().toggleBold().run(),
        italic: () => chain().toggleItalic().run(),
        underline: () => chain().toggleUnderline().run(),
        strike: () => chain().toggleStrike().run(),
        code: () => chain().toggleCode().run(),
      };
      run[mark]();
    },
    list: (kind) => {
      if (kind === 'bullet') chain().toggleBulletList().run();
      else chain().toggleOrderedList().run();
    },
    link: (href) => {
      if (!href) {
        chain().extendMarkRange('link').unsetLink().run();
        return;
      }
      if (!SAFE_LINK.test(href)) return;
      if (editor.state.selection.empty && !editor.isActive('link')) {
        chain()
          .insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] })
          .unsetMark('link')
          .run();
        return;
      }
      chain().extendMarkRange('link').setLink({ href }).run();
    },
    table: () => {
      chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    },
    tableAction: (action) => {
      const run: Record<ChatTableAction, () => boolean> = {
        addRowAfter: () => chain().addRowAfter().run(),
        addColumnAfter: () => chain().addColumnAfter().run(),
        deleteRow: () => chain().deleteRow().run(),
        deleteColumn: () => chain().deleteColumn().run(),
        deleteTable: () => chain().deleteTable().run(),
      };
      run[action]();
    },
    formats: () => ({
      bold: editor.isActive('bold'),
      italic: editor.isActive('italic'),
      underline: editor.isActive('underline'),
      strike: editor.isActive('strike'),
      code: editor.isActive('code'),
      bullet: editor.isActive('bulletList'),
      ordered: editor.isActive('orderedList'),
      link: editor.isActive('link'),
      table: editor.isActive('table'),
    }),
    inList: () => editor.isActive('listItem'),
    inTable: () => editor.isActive('table'),
    word: () => {
      const { selection } = editor.state;
      if (!selection.empty) return null;
      const { $from } = selection;
      // One character per position: line breaks and other leaves count as one.
      const line = $from.parent.textBetween(0, $from.parent.content.size, '\n', '\n');
      const at = $from.parentOffset;
      let start = at;
      while (start > 0 && !SPACE.test(line.charAt(start - 1))) start -= 1;
      let end = at;
      while (end < line.length && !SPACE.test(line.charAt(end))) end += 1;
      const base = $from.start();
      return { word: line.slice(start, end), start: base + start, end: base + end };
    },
    caretText: () => {
      const { selection } = editor.state;
      if (!selection.empty) return null;
      const { $from } = selection;
      const text = $from.parent.textBetween(0, $from.parent.content.size, '\n', '\n');
      return { text, caret: $from.parentOffset, base: $from.start(), inCode: editor.isActive('code') };
    },
    rectAt: (pos) => {
      try {
        const size = editor.state.doc.content.size;
        const box = editor.view.coordsAtPos(Math.max(0, Math.min(pos, size)));
        return new DOMRect(box.left, box.top, Math.max(0, box.right - box.left), Math.max(0, box.bottom - box.top));
      } catch {
        return null;
      }
    },
    replace: (start, end, text) => {
      const nodes = inlineNodes(text);
      if (nodes.length) chain().insertContentAt({ from: start, to: end }, nodes).run();
      else chain().deleteRange({ from: start, to: end }).run();
    },
    destroy: () => editor.destroy(),
  };
  return api;
}
