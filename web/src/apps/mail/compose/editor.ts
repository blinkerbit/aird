// The rich-text editor (TipTap). Loaded with import() only when a composer
// opens, so the section's first load never carries it.
import { Editor, type JSONContent } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { BackgroundColor, Color, FontFamily, FontSize, TextStyle } from '@tiptap/extension-text-style';
import { Highlight } from '@tiptap/extension-highlight';
import { Image } from '@tiptap/extension-image';
import { TextAlign } from '@tiptap/extension-text-align';
import { TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';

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
}

export type MarkName = 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight';

export interface MailEditor {
  getHTML(): string;
  getText(): string;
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
  fontFamily(value: string | null): void;
  fontSize(value: string | null): void;
  link(href: string | null): void;
  linkAt(): string | null;
  image(src: string, alt: string): void;
  table(): void;
  clearFormatting(): void;
  undo(): void;
  redo(): void;
  /** Re-render toolbar state on selection changes. */
  onState(listener: () => void): () => void;
  destroy(): void;
}

const SAFE_LINK = /^(?:https?:|mailto:|tel:)/i;

export function createEditor(options: EditorOptions): MailEditor {
  const listeners = new Set<() => void>();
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
      Image.configure({ inline: true, allowBase64: false }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      TableKit.configure({ table: { resizable: false } }),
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
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          options.onSubmit();
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        const images = files.filter((file) => file.type.startsWith('image/'));
        if (!images.length) return false;
        for (const file of images) void options.onImage(file).then((src) => src && api.image(src, file.name));
        return true;
      },
      handleDrop: (_view, event) => {
        const files = [...((event as DragEvent).dataTransfer?.files ?? [])];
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
      listeners.forEach((listener) => listener());
    },
    onSelectionUpdate: () => listeners.forEach((listener) => listener()),
  });

  const chain = () => editor.chain().focus();
  const api: MailEditor = {
    getHTML: () => editor.getHTML(),
    getText: () => editor.getText({ blockSeparator: '\n\n' }),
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
    table: () => {
      chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    },
    clearFormatting: () => {
      chain().unsetAllMarks().clearNodes().run();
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
