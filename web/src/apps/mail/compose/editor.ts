// The rich-text editor (TipTap). Loaded with import() only when a composer
// opens, so the section's first load never carries it.
import { Editor, type ChainedCommands, type JSONContent } from '@tiptap/core';
import type { Mark } from '@tiptap/pm/model';
import { StarterKit } from '@tiptap/starter-kit';
import { BackgroundColor, Color, FontFamily, FontSize, TextStyle } from '@tiptap/extension-text-style';
import { Highlight } from '@tiptap/extension-highlight';
import { Image } from '@tiptap/extension-image';
import { TextAlign } from '@tiptap/extension-text-align';
import { TableCell, TableHeader, TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { triggerAt, type RefTrigger } from '@lib/refs/parse';
import { inlineOfficeStyles, pastedImages, pastedLists } from './paste';
import { chipsIn, REF_NODE, RefNode, type ChipAttrs } from './ref-node';

export interface EditorOptions {
  readonly element: HTMLElement;
  readonly html: string;
  readonly placeholder: string;
  /** Spoken name of the editing area. */
  readonly label: string;
  readonly dir: 'auto' | 'ltr' | 'rtl';
  readonly spellcheck: boolean;
  readonly lang: string;
  readonly onChange: () => void;
  /** Images pasted or dropped: return the src to show (an object URL), or null to refuse. */
  readonly onImage: (file: File) => Promise<string | null>;
  /** Files dropped that aren't images: attach them. */
  readonly onFiles: (files: readonly File[]) => void;
  readonly onSubmit: () => void;
  /** A key pressed in the text, before the editor acts on it: true when it was used (an open suggestion list). */
  readonly onKey?: (event: KeyboardEvent) => boolean;
}

export type MarkName = 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight';
export type TableAction = 'addRowBefore' | 'addRowAfter' | 'deleteRow' | 'addColumnBefore' | 'addColumnAfter' | 'deleteColumn' | 'toggleHeaderRow' | 'mergeCells' | 'splitCell' | 'deleteTable';

/** "@ana" typed just before the cursor: what's typed, where it starts and ends, and where it is on screen. */
export interface MentionQuery {
  readonly query: string;
  readonly from: number;
  readonly to: number;
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}

/** A reference being typed at the cursor ("$$gro"): the trigger, its range in the document, and where it is on screen. */
export interface RefQuery {
  readonly trigger: RefTrigger;
  readonly from: number;
  readonly to: number;
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}

export interface MailEditor {
  getHTML(): string;
  /** The text; blocks are separated by a blank line unless asked otherwise. */
  getText(separator?: string): string;
  setHTML(html: string): void;
  isEmpty(): boolean;
  focus(where?: 'start' | 'end'): void;
  insertHTML(html: string): void;
  toggle(mark: MarkName): void;
  isActive(name: string, attributes?: Record<string, unknown>): boolean;
  heading(level: 1 | 2 | 3 | null): void;
  list(kind: 'bullet' | 'ordered'): void;
  quote(): void;
  codeBlock(): void;
  align(value: 'left' | 'center' | 'right' | 'justify'): void;
  color(value: string | null): void;
  /** Highlight in this colour (null: none). */
  highlight(value: string | null): void;
  fontFamily(value: string | null): void;
  fontSize(value: string | null): void;
  link(href: string | null): void;
  linkAt(): string | null;
  image(src: string, alt: string): void;
  /** The picture selected: its alt text and width (null: natural size). */
  imageAt(): { readonly alt: string; readonly width: number | null } | null;
  setImage(attributes: { readonly alt?: string; readonly width?: number | null }): void;
  table(): void;
  tableAction(action: TableAction): void;
  cellColor(value: string | null): void;
  clearFormatting(): void;
  /** Format painter: take the formatting where the cursor is; the next text selected gets it. Again: stop. */
  paint(): void;
  painting(): boolean;
  mentionAt(): MentionQuery | null;
  /** Replace from…to with this HTML (a mention). */
  insertAt(from: number, to: number, html: string): void;
  /** A reference being typed just before the cursor (every sign), or null. */
  refAt(): RefQuery | null;
  /** Replace from…to (a typed "$$gro") with a chip and a space, as one step (Undo brings the typing back). */
  insertRef(from: number, to: number, attrs: ChipAttrs): void;
  /** A chip at the cursor (the picker, a drop). */
  insertRefHere(attrs: ChipAttrs): void;
  /** Every chip in what was written. */
  chips(): ChipAttrs[];
  /** Where the cursor is on screen. */
  caretRect(): { readonly left: number; readonly top: number; readonly bottom: number } | null;
  undo(): void;
  redo(): void;
  /** Re-render toolbar state on selection changes. */
  onState(listener: () => void): () => void;
  destroy(): void;
}

const SAFE_LINK = /^(?:https?:|mailto:|tel:)/i;
/** Lines and padding, so tables look like tables in the recipient's mail app too. */
const CELL_STYLE = 'border:1px solid rgb(191, 191, 191);padding:4px 8px;vertical-align:top';
const MENTION = /(?:^|\s)@([\p{L}\p{N}._'-]{0,40})$/u;

/** A cell's background, kept from pastes (Excel) and set from the table menu. */
const cellBackground = {
  backgroundColor: {
    default: null,
    parseHTML: (element: HTMLElement) => element.style.backgroundColor || null,
    renderHTML: (attributes: Record<string, unknown>) => (typeof attributes.backgroundColor === 'string' && attributes.backgroundColor ? { style: `background-color:${attributes.backgroundColor}` } : {}),
  },
};

const StyledCell = TableCell.extend({
  addAttributes() {
    return { ...this.parent?.(), ...cellBackground };
  },
}).configure({ HTMLAttributes: { style: CELL_STYLE } });

const StyledHeader = TableHeader.extend({
  addAttributes() {
    return { ...this.parent?.(), ...cellBackground };
  },
}).configure({ HTMLAttributes: { style: `${CELL_STYLE};text-align:start` } });

export function createEditor(options: EditorOptions): MailEditor {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  let painter: readonly Mark[] | null = null;
  const editor = new Editor({
    element: options.element,
    content: options.html,
    extensions: [
      StarterKit.configure({
        link: { openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: 'https', isAllowedUri: (url) => SAFE_LINK.test(url) },
      }),
      TextStyle,
      Color,
      BackgroundColor,
      FontFamily,
      FontSize,
      Highlight.configure({ multicolor: true }),
      Image.configure({ inline: true, allowBase64: false, resize: { enabled: true, directions: ['bottom-right', 'bottom-left'], minWidth: 32, minHeight: 32, alwaysPreserveAspectRatio: true } }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      TableKit.configure({ table: { resizable: false, HTMLAttributes: { style: 'border-collapse:collapse' } }, tableCell: false, tableHeader: false }),
      StyledCell,
      StyledHeader,
      RefNode,
      Placeholder.configure({ placeholder: options.placeholder }),
    ],
    editorProps: {
      attributes: {
        class: 'mail-editor-content',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': options.label,
        dir: options.dir,
        spellcheck: String(options.spellcheck),
        ...(options.lang ? { lang: options.lang } : {}),
      },
      handleKeyDown: (_view, event) => {
        if (options.onKey?.(event)) return true;
        if (event.key === 'Escape' && painter) {
          painter = null;
          notify();
          return true;
        }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          options.onSubmit();
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const images = pastedImages(event.clipboardData);
        if (images.length) {
          for (const file of images) void options.onImage(file).then((src) => src && api.image(src, file.name));
          return true;
        }
        const lists = pastedLists(event.clipboardData);
        if (!lists) return false;
        api.insertHTML(lists);
        return true;
      },
      transformPastedHTML: inlineOfficeStyles,
      handleDrop: (_view, event) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (!files.length) return false;
        const images = files.filter((file) => file.type.startsWith('image/'));
        const others = files.filter((file) => !file.type.startsWith('image/'));
        for (const file of images) void options.onImage(file).then((src) => src && api.image(src, file.name));
        if (others.length) options.onFiles(others);
        return true;
      },
    },
    onUpdate: () => {
      options.onChange();
      notify();
    },
    onSelectionUpdate: notify,
  });

  const chain = () => editor.chain().focus();
  /** The painter's formatting goes onto the text just selected. */
  const applyPaint = () => {
    if (!painter || editor.state.selection.empty) return;
    let next: ChainedCommands = chain().unsetAllMarks();
    for (const mark of painter) next = next.setMark(mark.type.name, mark.attrs);
    painter = null;
    next.run();
    notify();
  };
  editor.view.dom.addEventListener('mouseup', () => setTimeout(applyPaint));
  editor.view.dom.addEventListener('keyup', (event) => {
    if (event.shiftKey) applyPaint();
  });

  const api: MailEditor = {
    getHTML: () => editor.getHTML(),
    getText: (separator = '\n\n') => editor.getText({ blockSeparator: separator }),
    setHTML: (html) => {
      editor.commands.setContent(html, { emitUpdate: false });
    },
    isEmpty: () => editor.isEmpty,
    focus: (where = 'start') => {
      editor.commands.focus(where);
    },
    insertHTML: (html) => {
      chain().insertContent(html).run();
    },
    toggle: (mark) => {
      const commands: Record<MarkName, () => boolean> = {
        bold: () => chain().toggleBold().run(),
        italic: () => chain().toggleItalic().run(),
        underline: () => chain().toggleUnderline().run(),
        strike: () => chain().toggleStrike().run(),
        code: () => chain().toggleCode().run(),
        highlight: () => chain().toggleHighlight().run(),
      };
      commands[mark]();
    },
    isActive: (name, attributes) => editor.isActive(name, attributes),
    heading: (level) => {
      if (level === null) chain().setParagraph().run();
      else chain().toggleHeading({ level }).run();
    },
    list: (kind) => {
      if (kind === 'bullet') chain().toggleBulletList().run();
      else chain().toggleOrderedList().run();
    },
    quote: () => {
      chain().toggleBlockquote().run();
    },
    codeBlock: () => {
      chain().toggleCodeBlock().run();
    },
    align: (value) => {
      chain().setTextAlign(value).run();
    },
    color: (value) => {
      if (value) chain().setColor(value).run();
      else chain().unsetColor().run();
    },
    highlight: (value) => {
      if (value) chain().setHighlight({ color: value }).run();
      else chain().unsetHighlight().run();
    },
    fontFamily: (value) => {
      if (value) chain().setFontFamily(value).run();
      else chain().unsetFontFamily().run();
    },
    fontSize: (value) => {
      if (value) chain().setFontSize(value).run();
      else chain().unsetFontSize().run();
    },
    link: (href) => {
      if (!href) chain().extendMarkRange('link').unsetLink().run();
      else if (SAFE_LINK.test(href)) chain().extendMarkRange('link').setLink({ href }).run();
    },
    linkAt: () => (editor.getAttributes('link').href as string | undefined) ?? null,
    image: (src, alt) => {
      chain().setImage({ src, alt }).run();
    },
    imageAt: () => {
      if (!editor.isActive('image')) return null;
      const attributes = editor.getAttributes('image') as { alt?: string | null; width?: number | string | null };
      const width = Number(attributes.width);
      return { alt: attributes.alt ?? '', width: Number.isFinite(width) && width > 0 ? width : null };
    },
    setImage: (attributes) => {
      // A new width drops the height, so the picture keeps its shape.
      const size = 'width' in attributes ? { width: attributes.width ?? null, height: null } : {};
      chain().updateAttributes('image', { ...('alt' in attributes ? { alt: attributes.alt } : {}), ...size }).run();
    },
    table: () => {
      chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    },
    tableAction: (action) => {
      const run: Record<TableAction, () => boolean> = {
        addRowBefore: () => chain().addRowBefore().run(),
        addRowAfter: () => chain().addRowAfter().run(),
        deleteRow: () => chain().deleteRow().run(),
        addColumnBefore: () => chain().addColumnBefore().run(),
        addColumnAfter: () => chain().addColumnAfter().run(),
        deleteColumn: () => chain().deleteColumn().run(),
        toggleHeaderRow: () => chain().toggleHeaderRow().run(),
        mergeCells: () => chain().mergeCells().run(),
        splitCell: () => chain().splitCell().run(),
        deleteTable: () => chain().deleteTable().run(),
      };
      run[action]();
    },
    cellColor: (value) => {
      chain().setCellAttribute('backgroundColor', value).run();
    },
    clearFormatting: () => {
      chain().unsetAllMarks().clearNodes().run();
    },
    paint: () => {
      painter = painter ? null : [...(editor.state.storedMarks ?? editor.state.selection.$from.marks())];
      notify();
    },
    painting: () => painter !== null,
    mentionAt: () => {
      const { selection } = editor.state;
      if (!selection.empty) return null;
      const { $from } = selection;
      const match = MENTION.exec($from.parent.textBetween(0, $from.parentOffset, undefined, '￼'));
      if (!match) return null;
      const query = match[1] ?? '';
      const from = $from.pos - query.length - 1;
      try {
        const at = editor.view.coordsAtPos(from);
        return { query, from, to: $from.pos, left: at.left, top: at.top, bottom: at.bottom };
      } catch {
        return null;
      }
    },
    insertAt: (from, to, html) => {
      chain().insertContentAt({ from, to }, html).run();
    },
    refAt: () => {
      const { selection } = editor.state;
      if (!selection.empty) return null;
      const { $from } = selection;
      // One character per inline node (a chip, a picture, a line break), as positions count them.
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
      const trigger = triggerAt(before, before.length);
      if (!trigger) return null;
      const from = $from.start() + trigger.start;
      try {
        const at = editor.view.coordsAtPos(from);
        return { trigger, from, to: $from.pos, left: at.left, top: at.top, bottom: at.bottom };
      } catch {
        return null;
      }
    },
    insertRef: (from, to, attrs) => {
      const after = editor.state.doc.textBetween(to, Math.min(to + 1, editor.state.doc.content.size), undefined, '\uFFFC');
      chain()
        .insertContentAt({ from, to }, [{ type: REF_NODE, attrs: { ...attrs } }, ...(after === ' ' ? [] : [{ type: 'text', text: ' ' }])])
        .run();
    },
    insertRefHere: (attrs) => {
      const { from } = editor.state.selection;
      const before = from > 1 ? editor.state.doc.textBetween(from - 1, from, undefined, '\uFFFC') : '';
      const lead = before && !/\s/.test(before) ? [{ type: 'text', text: ' ' }] : [];
      chain()
        .insertContent([...lead, { type: REF_NODE, attrs: { ...attrs } }, { type: 'text', text: ' ' }])
        .run();
    },
    chips: () => chipsIn(editor.state.doc),
    caretRect: () => {
      try {
        const at = editor.view.coordsAtPos(editor.state.selection.from);
        return { left: at.left, top: at.top, bottom: at.bottom };
      } catch {
        return null;
      }
    },
    undo: () => {
      chain().undo().run();
    },
    redo: () => {
      chain().redo().run();
    },
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy: () => {
      listeners.clear();
      editor.destroy();
    },
  };
  return api;
}

export type { JSONContent };
