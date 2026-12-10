// The board's lanes as GitLab fills them. GitLab's lists API gives only the
// lists people added (label, assignee, milestone…); its own "Open" list holds
// the open issues that are in no label list. The old page put unlabelled
// issues into every list without a label; here each kind of list is filled the
// way GitLab fills it, and kinds the server sends no data for (milestones,
// iterations) say so instead of showing wrong cards.
import type { Board, BoardIssue, ListKind } from './api';

/** A card quiet this long (days since the last comment) is flagged. */
export const STALE_DAYS = 3;

export interface Lane {
  readonly key: string;
  /** 'open' is GitLab's own first list. */
  readonly kind: ListKind | 'open';
  /** The label, assignee or milestone ('' for 'open' and unnamed kinds). */
  readonly name: string;
  readonly issues: readonly BoardIssue[];
  /** The server sends nothing to fill this kind of list from. */
  readonly unfilled: boolean;
}

export function lanesOf(board: Board): Lane[] {
  const labelLists = board.lists.filter((list) => list.kind === 'label');
  const labelNames = new Set(labelLists.map((list) => list.name.toLowerCase()));
  const inNoLabelList = (issue: BoardIssue) => !issue.labels.some((label) => labelNames.has(label.toLowerCase()));
  const open: Lane = { key: 'open', kind: 'open', name: '', issues: board.issues.filter(inNoLabelList), unfilled: false };
  const lanes = board.lists.map((list): Lane => {
    if (list.kind === 'label') {
      const name = list.name.toLowerCase();
      return { key: list.id, kind: 'label', name: list.name, issues: board.issues.filter((issue) => issue.labels.some((label) => label.toLowerCase() === name)), unfilled: false };
    }
    if (list.kind === 'assignee') {
      return {
        key: list.id,
        kind: 'assignee',
        name: list.name,
        issues: board.issues.filter((issue) => issue.assignees.some((person) => person.username === list.name || person.name === list.name)),
        unfilled: false,
      };
    }
    return { key: list.id, kind: list.kind, name: list.name, issues: [], unfilled: true };
  });
  return [open, ...lanes];
}

export function isStale(issue: BoardIssue): boolean {
  return issue.daysSinceComment !== null && issue.daysSinceComment >= STALE_DAYS;
}

/** Load as a share of the window, for a bar: 0 to 1 (over 1 is overbooked). */
export function loadShare(allocated: number, capacity: number): number {
  if (capacity <= 0) return allocated > 0 ? 1 : 0;
  return Math.max(0, allocated / capacity);
}
