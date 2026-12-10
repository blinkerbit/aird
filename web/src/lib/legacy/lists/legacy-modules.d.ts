// Types for the old Lists page's leftovers mover in aird/static/js, imported through @legacy.

declare module '@legacy/collab/blocks/migrate.js' {
  export interface OldListsReport {
    /** Lists whose waiting edits were sent. */
    lists: string[];
    /** Edits the server applied. */
    sent: number;
    /** Edits the server refused (it said why, per edit). */
    refused: number;
    /** Edits that can't be saved: the list is gone, or the reader can't edit it any more. */
    lost: number;
    /** List ids the old page had pinned. */
    pins: string[];
    /** Everything was moved and the old storage deleted; false: try again on a later visit. */
    finished: boolean;
  }
  export function migrateOldLists(options: { me: string; post: (url: string, body: unknown) => Promise<unknown> }): Promise<OldListsReport>;
}
