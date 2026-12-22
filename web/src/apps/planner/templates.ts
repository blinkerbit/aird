// Built-in templates for New from template (docs/planner-api.md §7). Each is
// made into a new private list on the person's device: its words come from
// the English catalogue, so a template reads in the person's language once
// there are others. Your own templates (lists saved with Save as template)
// come after these.
import type { MessageKey } from '@contracts/ui';
import type { ListView, TaskPriority } from '@lib/planner/types';

export interface BuiltInLine {
  readonly text: MessageKey;
  readonly depth?: number;
  readonly kind?: 'checkbox' | 'bullet';
  readonly priority?: TaskPriority;
}

export interface BuiltInTemplate {
  readonly id: string;
  readonly title: MessageKey;
  readonly description: MessageKey;
  readonly icon: 'users' | 'flag' | 'home' | 'user-plus' | 'globe';
  readonly view: ListView;
  readonly lines: readonly BuiltInLine[];
}

export const TEMPLATES: readonly BuiltInTemplate[] = [
  {
    id: 'meeting',
    title: 'planner.template.meeting.title',
    description: 'planner.template.meeting.description',
    icon: 'users',
    view: 'outline',
    lines: [
      { text: 'planner.template.meeting.agenda', kind: 'bullet' },
      { text: 'planner.template.meeting.updates', depth: 1, kind: 'bullet' },
      { text: 'planner.template.meeting.decisions', depth: 1, kind: 'bullet' },
      { text: 'planner.template.meeting.shareAgenda' },
      { text: 'planner.template.meeting.notes' },
      { text: 'planner.template.meeting.followUps', priority: 'high' },
    ],
  },
  {
    id: 'launch',
    title: 'planner.template.launch.title',
    description: 'planner.template.launch.description',
    icon: 'flag',
    view: 'board',
    lines: [
      { text: 'planner.template.launch.goals', priority: 'high' },
      { text: 'planner.template.launch.plan' },
      { text: 'planner.template.launch.build' },
      { text: 'planner.template.launch.test', depth: 1 },
      { text: 'planner.template.launch.docs', depth: 1 },
      { text: 'planner.template.launch.announce' },
      { text: 'planner.template.launch.review' },
    ],
  },
  {
    id: 'move',
    title: 'planner.template.move.title',
    description: 'planner.template.move.description',
    icon: 'home',
    view: 'timeline',
    lines: [
      { text: 'planner.template.move.book', priority: 'high' },
      { text: 'planner.template.move.address' },
      { text: 'planner.template.move.utilities' },
      { text: 'planner.template.move.pack' },
      { text: 'planner.template.move.clean' },
      { text: 'planner.template.move.keys' },
    ],
  },
  {
    id: 'onboarding',
    title: 'planner.template.onboarding.title',
    description: 'planner.template.onboarding.description',
    icon: 'user-plus',
    view: 'outline',
    lines: [
      { text: 'planner.template.onboarding.account', priority: 'high' },
      { text: 'planner.template.onboarding.welcome' },
      { text: 'planner.template.onboarding.buddy' },
      { text: 'planner.template.onboarding.firstWeek' },
      { text: 'planner.template.onboarding.checkIn' },
    ],
  },
  {
    id: 'trip',
    title: 'planner.template.trip.title',
    description: 'planner.template.trip.description',
    icon: 'globe',
    view: 'outline',
    lines: [
      { text: 'planner.template.trip.dates', priority: 'high' },
      { text: 'planner.template.trip.travel' },
      { text: 'planner.template.trip.stay' },
      { text: 'planner.template.trip.documents' },
      { text: 'planner.template.trip.packing' },
      { text: 'planner.template.trip.clothes', depth: 1 },
      { text: 'planner.template.trip.chargers', depth: 1 },
    ],
  },
];
