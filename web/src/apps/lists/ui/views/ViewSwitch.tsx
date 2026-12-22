// Planner: Outline, Board, Timeline or Workload for one list. Each person
// picks their own (setting lists.view, by list); the list's own `view`, which
// its owner sets, is where everyone starts.
import type { IconName } from '@contracts/ui';
import { Tabs } from '@kit/tabs';
import type { ListView } from '@lib/planner/types';
import { t, useSetting } from '@shell';
import type { ListRecord } from '../../data/model';
import { VIEWS } from '../../data/model';

export const VIEW_SETTING = 'lists.view';

const ICONS: Readonly<Record<ListView, IconName>> = { outline: 'list-tree', board: 'kanban', timeline: 'chart-gantt', workload: 'chart-bar' };

/** The view this person sees a list in, and how to change it. */
export function useListView(list: ListRecord): [ListView, (view: ListView) => void] {
  const [chosen, setChosen] = useSetting<Readonly<Record<string, ListView>> | undefined>(VIEW_SETTING);
  const view = chosen?.[list.id] ?? list.view ?? 'outline';
  return [VIEWS.includes(view) ? view : 'outline', (next) => setChosen({ ...chosen, [list.id]: next })];
}

export function ViewSwitch({ list, value, onChange }: Readonly<{ list: ListRecord; value: ListView; onChange: (view: ListView) => void }>) {
  return (
    <Tabs
      idBase={`lists-view-${list.id}`}
      items={VIEWS.map((view) => ({ id: view, label: t(`lists.view.${view}`), icon: ICONS[view] }))}
      value={value}
      onChange={(id) => onChange(id as ListView)}
      label={t('lists.view.label')}
      variant="pill"
      size="sm"
      class="lists-view-switch"
    />
  );
}
