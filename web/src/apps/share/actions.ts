// Share's actions, for any section with files selected (Files runs them by id
// with runActionById): "Share…" makes a new link for the selection, "Add to a
// share…" puts it in one of your shares, and "Show links…" (Files' "shared"
// mark) lists your links that include one path. Kept light: Files loads this
// module as soon as its screen opens, and the dialogs load in run.
//
// A selection is files.path refs whose id is the path from the person's top
// folder, without a leading slash ('Work/report.pdf'); `url` ending in '/'
// (or a title ending in '/') marks a folder, when the section knows. When it
// doesn't, the create dialog looks it up.
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';

function trimSlashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '/') start += 1;
  while (end > start && text[end - 1] === '/') end -= 1;
  return text.slice(start, end);
}

/** The selected paths, or none when something else is selected. */
export function selectedPaths(ctx: ActionContext): { path: string; isDir: boolean | null }[] {
  if (!ctx.selection.length || !ctx.selection.every((ref) => ref.kind === 'files.path')) return [];
  return ctx.selection
    .map((ref: EntityRef) => ({
      path: trimSlashes(ref.id.replaceAll('\\', '/')),
      isDir: ref.url?.endsWith('/') || ref.title?.endsWith('/') ? true : null,
    }))
    .filter((item) => item.path !== '');
}

const actions: readonly ActionDef[] = [
  {
    id: 'share.create',
    label: 'share.action.create',
    icon: 'share',
    group: 'share',
    bulk: true,
    when: (ctx) => selectedPaths(ctx).length > 0,
    run: async (ctx) => {
      const { shareSelection } = await import('./CreateDialog');
      return shareSelection(selectedPaths(ctx));
    },
  },
  {
    id: 'share.add',
    label: 'share.action.add',
    icon: 'plus',
    group: 'share',
    bulk: true,
    when: (ctx) => selectedPaths(ctx).length > 0,
    run: async (ctx) => {
      const { addToShare } = await import('./AddToShare');
      return addToShare(selectedPaths(ctx).map((item) => item.path));
    },
  },
  {
    id: 'share.details',
    label: 'share.action.details',
    icon: 'link',
    group: 'share',
    when: (ctx) => ctx.selection.length === 1 && selectedPaths(ctx).length === 1,
    run: async (ctx) => {
      const { openSharedDetails } = await import('./SharedDetails');
      const [item] = selectedPaths(ctx);
      if (item) await openSharedDetails(item.path);
    },
  },
];

export default actions;
