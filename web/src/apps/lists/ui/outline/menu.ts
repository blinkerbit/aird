// A line's menu (its ⋯ button, right click or long press).
import type { MenuEntry } from '@kit/menu';
import { t } from '@shell';
import type { Row } from '../../data/model';
import { indent } from '../../data/model';
import type { EditorContext } from './edits';
import { addAfter, duplicateBranch, indentRow, moveRow, outdentRow, removeBranch, setKind, toggleFold } from './edits';

const KINDS = ['checkbox', 'bullet', 'paragraph'] as const;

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

export function lineEntries(ctx: EditorContext, row: Row): MenuEntry[] {
  return [
    { id: 'details', label: t('lists.item.details'), icon: 'info', shortcut: 'Alt+Enter', run: () => ctx.onDetails(row.item.id) },
    ...structureEntries(ctx, row),
    ...kindEntries(ctx, row),
    ...foldEntries(ctx, row),
    ...deleteEntries(ctx, row),
  ];
}
