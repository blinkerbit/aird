// Icons only Lists' Planner parts use, registered when its screens load (a
// call, not an import for side effects: the package is marked side-effect free).
import { ChartBar, ChartGantt, CircleDashed, Kanban, LayoutTemplate, ListTree, Repeat, Trophy, UserMinus } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

export function registerListsIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    'user-minus': UserMinus,
    repeat: Repeat,
    kanban: Kanban,
    'chart-gantt': ChartGantt,
    'chart-bar': ChartBar,
    'list-tree': ListTree,
    'layout-template': LayoutTemplate,
    'circle-dashed': CircleDashed,
    trophy: Trophy,
  });
}
