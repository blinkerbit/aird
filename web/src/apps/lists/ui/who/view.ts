// What each row shows of "who changed what", worked out from the activity
// (see state.ts): marks as fetched on opening (until Mark as seen), live
// changes being shown now, ghost rows of removed items, and the history.
import type { Mark, MarkChange, Person } from '../../data/activity';
import type { ItemRecord } from '../../data/model';
import type { Ghost, People } from '../../data/who';
import { entriesByItem, ghostsOf, historyLine, peopleOf, personClass, personOf } from '../../data/who';
import type { LiveMark, WhoState } from './state';

export interface RowChange {
  readonly by: Person;
  /** The person's colour class (lists-person-N). */
  readonly colour: string;
  /** The net change since you last looked; null while only a live change shows. */
  readonly change: MarkChange | null;
  /** For an edit: the text when you last looked. */
  readonly before: string | null;
  /** "Ravi added · 09:10 → Asha checked · 10:42". */
  readonly history: string;
  readonly live: LiveMark | null;
}

export interface WhoView {
  /** By item id: rows that show a change. */
  readonly rows: ReadonlyMap<string, RowChange>;
  readonly ghosts: readonly Ghost[];
  /** Items with a change shown (for Show only changes). */
  readonly changed: ReadonlySet<string>;
  readonly people: People;
  /** Changes when the marked rows do (for watching which ones were on screen). */
  readonly key: string;
}

export const EMPTY_VIEW: WhoView = { rows: new Map(), ghosts: [], changed: new Set(), people: new Map(), key: '' };

/** Everyone the fetched activity names. */
export function whoPeople(who: Pick<WhoState, 'opened' | 'latest'>): People {
  return peopleOf([...(who.opened?.people ?? []), ...(who.latest?.people ?? [])]);
}

function markRow(mark: Mark, people: People, history: string): RowChange {
  return {
    by: personOf(people, mark.by),
    colour: personClass(mark.by),
    change: mark.change,
    before: mark.change === 'edited' && mark.before !== undefined ? mark.before : null,
    history,
    live: null,
  };
}

function liveRow(live: LiveMark, people: People, history: string): RowChange {
  return { by: personOf(people, live.by), colour: personClass(live.by), change: null, before: null, history, live };
}

export function whoView(who: WhoState, items: readonly ItemRecord[], restored: ReadonlySet<string>, people: People): WhoView {
  const { opened, latest } = who;
  if (!opened && !latest) return EMPTY_VIEW;
  const histories = entriesByItem(latest?.entries ?? opened?.entries ?? []);
  const here = new Set(items.map((item) => item.id));
  const historyOf = (id: string) => historyLine(histories.get(id) ?? [], people);
  // Marks as fetched on opening, until Mark as seen; a live change shows over its row's mark.
  const marks = opened && !who.calm ? opened.marks.filter((mark) => here.has(mark.itemId) && !who.settled.has(mark.itemId)) : [];
  const rows = new Map<string, RowChange>(marks.map((mark) => [mark.itemId, markRow(mark, people, historyOf(mark.itemId))]));
  for (const [id, live] of who.live) if (here.has(id)) rows.set(id, liveRow(live, people, historyOf(id)));
  const gone = opened && !who.calm ? opened.removed.filter((entry) => !restored.has(entry.itemId) && !here.has(entry.itemId)) : [];
  const ghosts = ghostsOf(gone);
  const ids = [...rows.keys()].sort((a, b) => a.localeCompare(b));
  const key = [...ids, '|', ...ghosts.map((ghost) => `${ghost.key}:${ghost.items.length}`)].join(',');
  return { rows, ghosts, changed: new Set(ids), people, key };
}
