// The calendar's settings, declared in the manifest (kept apart so the first
// page load doesn't carry the calendar's code). Read them with prefs.ts.
import type { SettingDef } from '@contracts/section';

export const SETTINGS: readonly SettingDef[] = [
  { key: 'calendar.view', default: null, scope: 'device' },
  { key: 'calendar.zone', default: '', scope: 'account' },
  { key: 'calendar.secondZone', default: '', scope: 'account' },
  { key: 'calendar.weekStart', default: null, scope: 'account' },
  { key: 'calendar.workDays', default: [1, 2, 3, 4, 5], scope: 'account' },
  { key: 'calendar.weekNumbers', default: false, scope: 'account' },
  { key: 'calendar.showDeclined', default: false, scope: 'account' },
  { key: 'calendar.dayStart', default: 8, scope: 'account' },
  { key: 'calendar.defaultDuration', default: 60, scope: 'account' },
  { key: 'calendar.hidden', default: [], scope: 'account' },
  { key: 'calendar.colors', default: {}, scope: 'account' },
  { key: 'calendar.birthdays', default: false, scope: 'account' },
  // With the Planner on: tasks with a due day show as to-dos.
  { key: 'calendar.todos', default: true, scope: 'account' },
];
