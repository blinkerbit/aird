// Menus built from Files' actions, so a right click, the "⋯" button, the
// selection bar and the command bar always offer the same things.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { actionContext, actionsFor, runAction, shortcutLabels } from '@actions';
import type { MenuEntry } from '@kit/menu';
import { t } from '@lib/i18n';
import { refOf } from '../data/refs';
import type { FileEntry } from '../data/types';

/** A line goes above these, grouping open / send / organise / delete. */
const SECTION_STARTS = new Set(['files.download', 'files.move', 'files.delete']);

function item(def: ActionDef, ctx: ActionContext): MenuEntry {
  return {
    id: def.id,
    label: t(def.label),
    icon: def.icon,
    shortcut: shortcutLabels(def.shortcut).join(' ') || undefined,
    danger: def.danger,
    run: () => runAction(def, ctx),
  };
}

/** The context for actions on these entries. */
export function contextFor(entries: readonly FileEntry[]): ActionContext {
  return { ...actionContext.value, section: 'files', selection: entries.map(refOf) };
}

/** What can be done to these entries (one, or the selection a right click landed in). */
export function entryMenu(entries: readonly FileEntry[]): MenuEntry[] {
  const ctx = contextFor(entries);
  const out: MenuEntry[] = [];
  if (entries.length > 1) out.push({ kind: 'heading', label: t('files.selection.count', { count: entries.length }) });
  for (const def of actionsFor(ctx, { section: 'files', group: 'files' })) {
    const last = out[out.length - 1];
    if (SECTION_STARTS.has(def.id) && last && last.kind !== 'separator' && last.kind !== 'heading') out.push({ kind: 'separator' });
    out.push(item(def, ctx));
  }
  return out;
}

/** What can be done in the folder shown: new folder, upload, refresh, search, GitLab. */
export function folderMenu(ids?: ReadonlySet<string>): MenuEntry[] {
  const ctx: ActionContext = { ...actionContext.value, section: 'files', selection: [] };
  return actionsFor(ctx, { section: 'files', group: 'files-folder' })
    .filter((def) => !ids || ids.has(def.id))
    .map((def) => item(def, ctx));
}
