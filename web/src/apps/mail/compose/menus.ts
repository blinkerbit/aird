// The composer's menus as data: the format bar's buttons and its "more"
// menu (with colours, tables and pictures), send later, and the options.
import type { MessageKey } from '@contracts/ui';
import { promptDialog } from '@kit/dialog';
import type { MenuEntry, MenuItem } from '@kit/menu';
import { formatInstant } from '@lib/time';
import { t } from '@shell';
import type { MailEditor, MarkName, TableAction } from './editor';
import { plural } from '../i18n';
import type { LaterPreset } from './helpers';
import type { Priority } from './prepare';

export interface FormatButton {
  readonly id: string;
  readonly icon: string;
  readonly label: string;
  readonly active: boolean;
  readonly run: () => void;
}

interface Swatch {
  readonly id: string;
  readonly label: MessageKey;
  readonly value: string;
}

/** Text colours that read on white and on dark mail apps alike. */
const TEXT_COLOURS: readonly Swatch[] = [
  { id: 'red', label: 'mail.format.colourRed', value: 'rgb(220, 38, 38)' },
  { id: 'orange', label: 'mail.format.colourOrange', value: 'rgb(234, 88, 12)' },
  { id: 'green', label: 'mail.format.colourGreen', value: 'rgb(22, 163, 74)' },
  { id: 'blue', label: 'mail.format.colourBlue', value: 'rgb(37, 99, 235)' },
  { id: 'purple', label: 'mail.format.colourPurple', value: 'rgb(147, 51, 234)' },
  { id: 'grey', label: 'mail.format.colourGrey', value: 'rgb(107, 114, 128)' },
];

/** Highlight and cell backgrounds: light, so text stays readable. */
const FILLS: readonly Swatch[] = [
  { id: 'yellow', label: 'mail.format.fillYellow', value: 'rgb(254, 240, 138)' },
  { id: 'green', label: 'mail.format.fillGreen', value: 'rgb(187, 247, 208)' },
  { id: 'blue', label: 'mail.format.fillBlue', value: 'rgb(191, 219, 254)' },
  { id: 'pink', label: 'mail.format.fillPink', value: 'rgb(251, 207, 232)' },
  { id: 'grey', label: 'mail.format.fillGrey', value: 'rgb(229, 231, 235)' },
];

const swatches = (list: readonly Swatch[], none: string, apply: (value: string | null) => void): MenuEntry[] => [
  { id: 'none', label: none, run: () => apply(null) },
  ...list.map((swatch) => ({ id: swatch.id, label: t(swatch.label), run: () => apply(swatch.value) })),
];

export async function askLink(editor: MailEditor): Promise<void> {
  const href = await promptDialog({ title: t('mail.format.link'), label: t('mail.format.linkUrl'), value: editor.linkAt() ?? 'https://', confirmLabel: t('mail.format.apply') });
  if (href !== null) editor.link(href.trim() || null);
}

async function askAlt(editor: MailEditor): Promise<void> {
  const alt = await promptDialog({ title: t('mail.format.altTitle'), label: t('mail.format.alt'), body: t('mail.format.altHint'), value: editor.imageAt()?.alt ?? '', confirmLabel: t('mail.format.apply') });
  if (alt !== null) editor.setImage({ alt: alt.trim() });
}

export function formatButtons(editor: MailEditor): FormatButton[] {
  const mark = (name: MarkName, icon: string, label: string): FormatButton => ({ id: name, icon, label, active: editor.isActive(name), run: () => editor.toggle(name) });
  return [
    mark('bold', 'bold', t('mail.format.bold')),
    mark('italic', 'italic', t('mail.format.italic')),
    mark('underline', 'underline', t('mail.format.underline')),
    mark('strike', 'strikethrough', t('mail.format.strike')),
    { id: 'bullet', icon: 'list', label: t('mail.format.bullets'), active: editor.isActive('bulletList'), run: () => editor.list('bullet') },
    { id: 'ordered', icon: 'list-ordered', label: t('mail.format.numbers'), active: editor.isActive('orderedList'), run: () => editor.list('ordered') },
    { id: 'quote', icon: 'text-quote', label: t('mail.format.quote'), active: editor.isActive('blockquote'), run: () => editor.quote() },
    { id: 'link', icon: 'link', label: t('mail.format.link'), active: editor.isActive('link'), run: () => void askLink(editor) },
    { id: 'painter', icon: 'paintbrush', label: t('mail.format.painter'), active: editor.painting(), run: () => editor.paint() },
  ];
}

export function colourMenu(editor: MailEditor): MenuEntry[] {
  return [
    { kind: 'heading', label: t('mail.format.textColour') },
    ...swatches(TEXT_COLOURS, t('mail.format.colourAuto'), (value) => editor.color(value)),
    { kind: 'separator' },
    { id: 'highlight', label: t('mail.format.highlight'), icon: 'highlighter', items: swatches(FILLS, t('mail.format.noHighlight'), (value) => editor.highlight(value)) },
  ];
}

const TABLE_ACTIONS: readonly { readonly action: TableAction; readonly label: MessageKey; readonly danger?: boolean }[] = [
  { action: 'addRowBefore', label: 'mail.format.rowAbove' },
  { action: 'addRowAfter', label: 'mail.format.rowBelow' },
  { action: 'deleteRow', label: 'mail.format.deleteRow' },
  { action: 'addColumnBefore', label: 'mail.format.columnBefore' },
  { action: 'addColumnAfter', label: 'mail.format.columnAfter' },
  { action: 'deleteColumn', label: 'mail.format.deleteColumn' },
  { action: 'toggleHeaderRow', label: 'mail.format.headerRow' },
  { action: 'mergeCells', label: 'mail.format.mergeCells' },
  { action: 'splitCell', label: 'mail.format.splitCell' },
];

/** Row and column tools, shown while the cursor is in a table. */
export function tableMenu(editor: MailEditor): MenuEntry[] {
  return [
    ...TABLE_ACTIONS.map((item): MenuItem => ({ id: item.action, label: t(item.label), run: () => editor.tableAction(item.action) })),
    { id: 'cellColour', label: t('mail.format.cellColour'), icon: 'paint-bucket', items: swatches(FILLS, t('mail.format.noFill'), (value) => editor.cellColor(value)) },
    { kind: 'separator' },
    { id: 'deleteTable', label: t('mail.format.deleteTable'), icon: 'trash', danger: true, run: () => editor.tableAction('deleteTable') },
  ];
}

const IMAGE_SIZES: readonly { readonly id: string; readonly label: MessageKey; readonly width: number | null }[] = [
  { id: 'small', label: 'mail.format.imageSmall', width: 160 },
  { id: 'medium', label: 'mail.format.imageMedium', width: 320 },
  { id: 'large', label: 'mail.format.imageLarge', width: 560 },
  { id: 'full', label: 'mail.format.imageOriginal', width: null },
];

/** Size and alt text for the picture selected. */
export function imageMenu(editor: MailEditor): MenuEntry[] {
  const width = editor.imageAt()?.width ?? null;
  return [
    { kind: 'heading', label: t('mail.format.imageSize') },
    ...IMAGE_SIZES.map((size): MenuItem => ({ id: size.id, label: t(size.label), checked: width === size.width, run: () => editor.setImage({ width: size.width }) })),
    { kind: 'separator' },
    { id: 'alt', label: t('mail.format.alt'), icon: 'captions', hint: editor.imageAt()?.alt || undefined, run: () => askAlt(editor) },
  ];
}

export function formatMenu(editor: MailEditor, pastePlain: () => void): MenuEntry[] {
  return [
    { id: 'h1', label: t('mail.format.heading'), icon: 'heading', run: () => editor.heading(2) },
    { id: 'p', label: t('mail.format.paragraph'), icon: 'pilcrow', run: () => editor.heading(null) },
    { id: 'code', label: t('mail.format.code'), icon: 'code', run: () => editor.codeBlock() },
    { id: 'table', label: t('mail.format.table'), icon: 'table', run: () => editor.table() },
    { kind: 'separator' },
    { id: 'left', label: t('mail.format.alignLeft'), icon: 'align-left', run: () => editor.align('left') },
    { id: 'center', label: t('mail.format.alignCenter'), icon: 'align-center', run: () => editor.align('center') },
    { id: 'right', label: t('mail.format.alignRight'), icon: 'align-right', run: () => editor.align('right') },
    { kind: 'separator' },
    {
      id: 'size',
      label: t('mail.format.size'),
      icon: 'a-large-small',
      items: [
        { id: 'small', label: t('mail.format.small'), run: () => editor.fontSize('0.85em') },
        { id: 'normal', label: t('mail.format.normal'), run: () => editor.fontSize(null) },
        { id: 'large', label: t('mail.format.large'), run: () => editor.fontSize('1.25em') },
        { id: 'huge', label: t('mail.format.huge'), run: () => editor.fontSize('1.75em') },
      ],
    },
    {
      id: 'font',
      label: t('mail.format.font'),
      icon: 'type',
      items: [
        { id: 'sans', label: t('mail.format.sans'), run: () => editor.fontFamily(null) },
        { id: 'serif', label: t('mail.format.serif'), run: () => editor.fontFamily('Georgia, serif') },
        { id: 'mono', label: t('mail.format.mono'), run: () => editor.fontFamily('ui-monospace, monospace') },
      ],
    },
    { id: 'pastePlain', label: t('mail.format.pastePlain'), icon: 'clipboard-type', shortcut: 'Ctrl+Shift+V', run: pastePlain },
    { id: 'clear', label: t('mail.format.clear'), icon: 'remove-formatting', run: () => editor.clearFormatting() },
  ];
}

export interface Awake {
  /** Who: the first recipient's name or address. */
  readonly who: string;
  /** Their next morning, when it's night for them now. */
  readonly at: number;
}

const presetHint = (at: number) => formatInstant(at, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** Send later (presets, their morning, a chosen time) and send with a follow-up reminder. */
export function laterMenu(presets: readonly LaterPreset[], awake: Awake | null, send: (at: number | null, remindDays?: number) => void, custom: () => void): MenuEntry[] {
  return [
    { kind: 'heading', label: t('mail.later.heading') },
    ...presets.map((preset): MenuItem => ({ id: preset.id, label: preset.label, hint: presetHint(preset.at), icon: 'clock', run: () => send(preset.at) })),
    ...(awake ? [{ id: 'awake', label: t('mail.later.whenAwake', { name: awake.who }), hint: presetHint(awake.at), icon: 'sun-moon', run: () => send(awake.at) }] : []),
    { id: 'custom', label: t('mail.later.custom'), icon: 'calendar-clock', run: custom },
    { kind: 'separator' },
    { kind: 'heading', label: t('mail.followUp.heading') },
    ...[1, 3, 7].map((days): MenuItem => ({ id: `remind-${days}`, label: t('mail.followUp.sendRemind', { count: days }), icon: 'bell-ring', run: () => send(null, days) })),
  ];
}

const PRIORITIES = ['high', 'normal', 'low'] as const satisfies readonly Priority[];

export interface OptionsInput {
  readonly plain: boolean;
  readonly withSignature: boolean;
  readonly hasSignature: boolean;
  /** The company footer can be left off (it isn't locked). */
  readonly footerOptional: boolean;
  readonly withFooter: boolean;
  readonly receipt: boolean;
  readonly priority: Priority;
  readonly dsn: boolean;
  readonly requireTls: boolean;
  /** The folder the message (and what it answers) is filed in, by name. */
  readonly fileIn: string | null;
  readonly tags: number;
  readonly onPlain: () => void;
  readonly onSignature: () => void;
  readonly onFooter: () => void;
  readonly onReceipt: () => void;
  readonly onPriority: (value: Priority) => void;
  readonly onDsn: () => void;
  readonly onRequireTls: () => void;
  readonly onFile: () => unknown;
  readonly onTags: () => unknown;
  readonly onTemplate: () => unknown;
  readonly onSaveTemplate: () => unknown;
  readonly onDiscard: () => void;
}

/** The composer's options: format, signature, receipt, priority, delivery, filing, templates and discard. */
export function optionsMenu(input: OptionsInput): MenuEntry[] {
  return [
    { id: 'plain', label: input.plain ? t('mail.compose.richText') : t('mail.compose.plainText'), icon: 'type', run: input.onPlain },
    { id: 'signature', label: t('mail.compose.signature'), checked: input.withSignature, disabled: !input.hasSignature, run: input.onSignature },
    ...(input.footerOptional ? [{ id: 'footer', label: t('mail.compose.footer'), checked: input.withFooter, run: input.onFooter }] : []),
    { kind: 'separator' },
    { id: 'priority', label: t('mail.compose.priority'), items: PRIORITIES.map((value) => ({ id: value, label: t(`mail.compose.priority.${value}`), checked: input.priority === value, run: () => input.onPriority(value) })) },
    { id: 'receipt', label: t('mail.compose.askReceipt'), checked: input.receipt, run: input.onReceipt },
    { id: 'dsn', label: t('mail.compose.dsn'), hint: t('mail.compose.dsnHint'), checked: input.dsn, run: input.onDsn },
    { id: 'requireTls', label: t('mail.compose.requireTls'), hint: t('mail.compose.requireTlsHint'), checked: input.requireTls, run: input.onRequireTls },
    { kind: 'separator' },
    { id: 'file', label: input.fileIn ? t('mail.compose.filedIn', { folder: input.fileIn }) : t('mail.compose.fileIn'), icon: 'folder-input', checked: input.fileIn ? true : undefined, run: input.onFile },
    { id: 'tags', label: input.tags ? plural('mail.compose.tagged', input.tags) : t('mail.compose.tag'), icon: 'tag', checked: input.tags ? true : undefined, run: input.onTags },
    { kind: 'separator' },
    { id: 'templates', label: t('mail.compose.templates'), icon: 'file-text', run: input.onTemplate },
    { id: 'saveTemplate', label: t('mail.compose.saveTemplate'), icon: 'file-plus', run: input.onSaveTemplate },
    { kind: 'separator' },
    { id: 'discard', label: t('mail.compose.discard'), icon: 'trash', danger: true, run: input.onDiscard },
  ];
}
