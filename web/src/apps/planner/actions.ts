// The Planner's actions (docs/planner-api.md §11):
//   planner.add-task   "Add a task": the words of the first item given (its
//                      title: a chat message's text, a poll's outcome) and the
//                      list given ({kind: 'lists.list', id}), else one to pick;
//                      the words are read for a due day, people and the rest,
//                      and sealed first on an end-to-end list. In the command
//                      bar with nothing given, an empty form.
//   planner.open-task  Never shown: open a task ({kind: 'lists.item', id}) in
//                      its list (the calendar's to-dos, chat cards). It goes
//                      to the Lists address, which the Planner takes while
//                      its flag is on (manifest.ts legacyUrls) and Lists
//                      shows otherwise.
//   planner.open       Go to the Planner.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

/** The words and list an add-task call was given. */
export function addTaskInput(ctx: ActionContext): { readonly text: string; readonly listId: string | null } {
  const list = ctx.selection.find((ref) => ref.kind === 'lists.list' && ref.id);
  const words = ctx.selection.find((ref) => ref.kind !== 'lists.list' && (ref.title ?? '').trim());
  return { text: (words?.title ?? '').trim().slice(0, 2000), listId: list?.id ?? null };
}

const actions: readonly ActionDef[] = [
  {
    id: 'planner.add-task',
    label: 'planner.add.title',
    icon: 'plus',
    group: 'planner',
    when: () => true,
    run: async (ctx) => {
      const { text, listId } = addTaskInput(ctx);
      const { openQuickAdd } = await import('./lists-bridge');
      await openQuickAdd(text, listId);
    },
  },
  {
    id: 'planner.open-task',
    label: 'planner.open',
    group: 'planner',
    when: () => false,
    run: (ctx) => {
      const item = ctx.selection.find((ref) => ref.kind === 'lists.item' && ref.id);
      if (!item) return Promise.resolve();
      const list = item.accountId ? `id=${encodeURIComponent(item.accountId)}&` : '';
      navigate(`/lists?${list}note=${encodeURIComponent(item.id)}`);
      return Promise.resolve();
    },
  },
  { id: 'planner.open', label: 'planner.open', icon: 'list-checks', group: 'planner', when: () => true, run: () => Promise.resolve(navigate('/planner')) },
];

export default actions;
