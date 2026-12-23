// Planner wire shapes (docs/planner-api.md §2, §6, §9). Hand-written, like the
// Lists and Polls records: neither is in wire.schema.json.

export type TaskStatus = 'todo' | 'doing' | 'blocked' | 'done';
export type TaskPriority = 'none' | 'low' | 'normal' | 'high' | 'urgent';
export type ListRole = 'owner' | 'editor' | 'commenter' | 'viewer';
export type ListView = 'outline' | 'board' | 'timeline' | 'workload';
export type PollKind = 'single' | 'multi' | 'ranked' | 'time';

export interface Assignee {
  readonly user: string;
  /** When this person finished their part ("everyone must finish"), or null. */
  readonly doneAt: string | null;
}

/** The Planner fields a list line carries on top of today's ItemRecord (§2). */
export interface TaskFields {
  readonly status: TaskStatus;
  readonly priority: TaskPriority;
  readonly startAt: string | null;
  /** 'YYYY-MM-DD' when the task has a day but no time (dueAt is then 09:00 that day). */
  readonly dueDate: string | null;
  /** An RRULE body such as 'FREQ=WEEKLY;BYDAY=MO', or null. */
  readonly repeat: string | null;
  readonly assignees: readonly Assignee[];
  readonly allMustFinish: boolean;
  readonly blockedBy: readonly string[];
  readonly commentCount: number;
  readonly subtasks: { readonly done: number; readonly total: number } | null;
}

/** A line as /api/next/planner/tasks sends it: the ListItem record with the Planner fields. */
export interface TaskItem extends TaskFields {
  readonly id: string;
  readonly listId: string;
  readonly kind: 'checkbox' | 'bullet' | 'paragraph';
  /** Plain text, or a sealed value on an end-to-end list (open it as Lists does). */
  readonly text: string;
  readonly done: boolean;
  readonly depth: number;
  readonly order: string;
  readonly labels: readonly string[];
  readonly notes: string;
  readonly dueAt: string | null;
  readonly remindAt: string | null;
  readonly members: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskListInfo {
  readonly id: string;
  /** Plain, or sealed when e2e. */
  readonly title: string;
  readonly e2e: boolean;
  readonly role: ListRole;
  readonly organizer: string;
}

export type TaskScope = 'assigned' | 'created' | 'all' | 'calendar';

export interface TaskQuery {
  readonly scope?: TaskScope;
  /** 'YYYY-MM-DD', compared with the due day in zone. */
  readonly from?: string;
  readonly to?: string;
  readonly zone?: string;
  readonly includeDone?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface TaskPage {
  readonly items: readonly TaskItem[];
  readonly lists: Readonly<Record<string, TaskListInfo>>;
  readonly cursor: string | null;
}

/** POST /api/next/planner/tasks/<itemId>: a quick change (§6). */
export interface TaskChange {
  readonly done?: boolean;
  readonly status?: TaskStatus;
  readonly dueAt?: string | null;
  readonly dueDate?: string | null;
  readonly take?: boolean;
  readonly drop?: boolean;
  readonly finish?: boolean;
}

export interface SavedFilter {
  readonly id: string;
  readonly name: string;
  readonly query: TaskQuery & { readonly labels?: readonly string[]; readonly priority?: readonly TaskPriority[]; readonly listIds?: readonly string[] };
}

export interface PlannerSettings {
  /** 'HH:MM', or null for no digest. */
  readonly digestTime: string | null;
  readonly digestEmail: boolean;
  /** IANA zone; null (GET) while the person never saved one: the Planner then saves the device's (rememberZone). */
  readonly zone: string | null;
}

export interface PollResult {
  readonly winner: string | null;
  readonly rounds: readonly { readonly counts: Readonly<Record<string, number>>; readonly out: string | null }[];
  readonly decidedAt: string;
}
