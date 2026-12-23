// A line's menu (its ⋯ button, right click or long press).
import type { MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { copyReference, nameFor } from '@lib/refs';
import { t } from '@shell';
import type { Row } from '../../data/model';
import { indent } from '../../data/model';
import type { EditorContext } from './edits';
import { addAfter, duplicateBranch, indentRow, moveRow, outdentRow, removeBranch, setKind, toggleFold } from './edits';

const KINDS = ['checkbox', 'bullet', 'paragraph'] as const;

/**
 * "Copy reference" for one line: `$$<list>/<line>`, which becomes a chip for this very line when
 * pasted into a chat, an email or another list (docs/references-plan.md, "every item's menu").
 * The server names the line from its stored text, so no words go with the request (an end-to-end
 * line's words stay on the device).
 */
export async function copyLineReference(ctx: EditorContext, row: Row): Promise<void> {
  try {
    const named = await nameFor({ kind: 'line', id: row.item.id, title: '' });
    const first = ctx.valueOf(row.item).trim().split('\n')[0] ?? '';
    await copyReference({ kind: 'line', name: named.name }, first || ctx.list.title);
    toast({ message: t('lists.copied.lineMention'), tone: 'success' });
  } catch {
    toast({ message: t('lists.copied.lineFailed'), tone: 'error' });
  }
}

function referenceEntries(ctx: EditorContext, row: Row): MenuEntry[] {
  if (!ctx.list.slug) return [];
  return [{ id: 'mention', label: t('lists.copyMention'), icon: 'at-sign', run: () => void copyLineReference(ctx, row) }];
}

/** What the line's menu may offer beyond the list's own rules. */
export interface LineMenuOptions {
  /** "Send to chat" for a task: the Planner is on and the person has Chat. */
  readonly sendToChat?: boolean;
}

/**
 * "Send to chat" (the Planner): the task goes into a chat as a card with a tick. It gives the
 * chat's people no access to the list; the picker loads only when it is chosen.
 */
function chatEntries(ctx: EditorContext, row: Row, options: LineMenuOptions): MenuEntry[] {
  if (!options.sendToChat || row.item.kind !== 'checkbox') return [];
  // The menu shows an error if the picker can't load.
  const send = () => {
    const first = ctx.valueOf(row.item).trim().split('\n')[0] ?? '';
    return import('../ChatShare').then(({ sendLineToChat }) => sendLineToChat(ctx.list, { id: row.item.id, title: first }));
  };
  return [{ id: 'chat', label: t('lists.chat.sendLine'), icon: 'message', run: send }];
}

function structureEntries(ctx: EditorContext, row: Row): MenuEntry[] {
  if (!ctx.structure) return [];
  return [
    { kind: 'separator' },
    { id: 'add', label: t('lists.item.addBelow'), icon: 'plus', run: () => addAfter(ctx, row) },
    {
      id: 'duplicate',
      label: t(row.parent ? 'lists.item.duplicateBranch' : 'lists.item.duplicate'),
      icon: 'copy',
      run: () => {
        duplicateBranch(ctx, row);
      },
    },
    { id: 'indent', label: t('lists.item.indent'), icon: 'chevron-right', shortcut: 'Tab', disabled: !indent(ctx.items, row.index), run: () => indentRow(ctx, row) },
    { id: 'outdent', label: t('lists.item.outdent'), icon: 'chevron-left', shortcut: 'Shift+Tab', disabled: !row.item.depth, run: () => outdentRow(ctx, row) },
    { id: 'up', label: t('lists.item.moveUp'), icon: 'chevron-up', shortcut: 'Alt+Shift+↑', run: () => moveRow(ctx, row, -1) },
    { id: 'down', label: t('lists.item.moveDown'), icon: 'chevron-down', shortcut: 'Alt+Shift+↓', run: () => moveRow(ctx, row, 1) },
  ];
}

function kindEntries(ctx: EditorContext, row: Row): MenuEntry[] {
  if (!ctx.list.canEdit) return [];
  const { item } = row;
  return [
    { kind: 'separator' },
    {
      id: 'kind',
      label: t('lists.item.turnInto'),
      icon: 'list-checks',
      items: KINDS.map((kind) => ({ id: kind, label: t(`lists.kind.${kind}`), checked: item.kind === kind, run: () => setKind(ctx, item, kind) })),
    },
  ];
}

function foldEntries(ctx: EditorContext, row: Row): MenuEntry[] {
  if (!row.parent) return [];
  const { item } = row;
  return [{ id: 'fold', label: t(item.collapsed ? 'lists.item.unfold' : 'lists.item.fold'), icon: item.collapsed ? 'chevron-down' : 'chevron-up', shortcut: 'Ctrl+.', run: () => toggleFold(ctx, item) }];
}

function deleteEntries(ctx: EditorContext, row: Row): MenuEntry[] {
  if (!ctx.list.canEdit) return [];
  return [{ kind: 'separator' }, { id: 'delete', label: t(row.parent ? 'lists.item.deleteBranch' : 'lists.item.delete'), icon: 'trash', danger: true, run: () => removeBranch(ctx, row) }];
}

export function lineEntries(ctx: EditorContext, row: Row, options: LineMenuOptions = {}): MenuEntry[] {
  return [
    { id: 'details', label: t('lists.item.details'), icon: 'info', shortcut: 'Alt+Enter', run: () => ctx.onDetails(row.item.id) },
    ...referenceEntries(ctx, row),
    ...chatEntries(ctx, row, options),
    ...structureEntries(ctx, row),
    ...kindEntries(ctx, row),
    ...foldEntries(ctx, row),
    ...deleteEntries(ctx, row),
  ];
}
