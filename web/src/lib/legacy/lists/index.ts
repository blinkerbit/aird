// What the old Lists page left in this browser: edits it hadn't sent, its
// pinned lists, its own copy of the lists. The mover is the old page's code
// (aird/static/js/collab/blocks/migrate.js, which may use the browser's
// storage); the caller hands in how to POST (the engine's http, signed in).
import type { OldListsReport } from '@legacy/collab/blocks/migrate.js';

export type { OldListsReport };

export type Post = (url: string, body: unknown) => Promise<unknown>;

const EMPTY: OldListsReport = { lists: [], sent: 0, refused: 0, lost: 0, pins: [], finished: false };
let running: Promise<OldListsReport> | null = null;

/** Move the old page's leftovers once per page load (again on a later load if something was left). */
export function migrateOldLists(me: string, post: Post): Promise<OldListsReport> {
  running ??= import('@legacy/collab/blocks/migrate.js')
    .then(({ migrateOldLists: move }) => move({ me, post }))
    .catch(() => EMPTY);
  return running;
}
