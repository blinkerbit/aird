// One-time move of what the old Lists page kept in this browser, run by the
// new Lists screen (web/src/lib/legacy/lists):
// * edits it hadn't sent (IndexedDB aird-list-blocks, store `ops`, rows with
//   `pending`) go through the old sync route, exactly as the old page would
//   have sent them (the server skips ops it already has, by opId);
// * its pinned lists (localStorage aird-list-pins) are handed back, to be
//   pinned in the account;
// * the rest (its copy of the lists, its actor id, display choices) is
//   deleted, but only once every waiting edit was sent or refused for good.

const DB_NAME = 'aird-list-blocks';
const KEYS = ['aird-list-actor', 'aird-list-pins', 'aird-lists-meta'];
const TYPE_PREFIX = 'aird-add-type:';
// A sync with this "since" sends nothing back (HLCs start with digits).
const NOTHING_NEWER = '~';

function storage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

function readPins(store) {
  try {
    const pins = JSON.parse(store?.getItem('aird-list-pins') || '{}');
    return Array.isArray(pins?.lists) ? pins.lists.filter((id) => typeof id === 'string' && id) : [];
  } catch {
    return [];
  }
}

async function databaseExists() {
  if (typeof indexedDB === 'undefined') return false;
  if (typeof indexedDB.databases === 'function') {
    try {
      return (await indexedDB.databases()).some((db) => db.name === DB_NAME);
    } catch {
      // Unknown: open it (an empty one is deleted afterwards).
    }
  }
  return true;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('blocked'));
  });
}

function pendingOps(db) {
  if (!db.objectStoreNames.contains('ops')) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const request = db.transaction('ops').objectStore('ops').getAll();
    request.onsuccess = () => resolve((request.result || []).filter((op) => op && op.pending && op.listId && op.opId));
    request.onerror = () => reject(request.error);
  });
}

function deleteDatabase() {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve(true);
    request.onerror = () => resolve(false);
    // The old page is still open in another tab: try again next time.
    request.onblocked = () => resolve(false);
  });
}

function byList(ops) {
  const lists = new Map();
  for (const op of ops) {
    const sent = { ...op };
    delete sent.pending;
    if (!lists.has(op.listId)) lists.set(op.listId, []);
    lists.get(op.listId).push(sent);
  }
  return lists;
}

// Refusals that won't change on a retry: the list is gone, or not the reader's any more.
const FINAL = new Set([400, 403, 404, 410]);

/**
 * @param {{ me: string, post: (url: string, body: unknown) => Promise<any> }} options
 * @returns {Promise<{ lists: string[], sent: number, refused: number, lost: number, pins: string[], finished: boolean }>}
 */
export async function migrateOldLists({ me, post }) {
  const store = storage();
  const report = { lists: [], sent: 0, refused: 0, lost: 0, pins: readPins(store), finished: false };
  let finished = true;
  if (await databaseExists()) {
    let ops = [];
    try {
      const db = await openDatabase();
      try {
        ops = await pendingOps(db);
      } finally {
        db.close();
      }
    } catch {
      return report;
    }
    const actor = store?.getItem('aird-list-actor') || me;
    for (const [listId, listOps] of byList(ops)) {
      try {
        const reply = await post(`/api/lists/${encodeURIComponent(listId)}/sync`, { actor_id: actor, since_hlc: NOTHING_NEWER, ops: listOps });
        const applied = Array.isArray(reply?.applied) ? reply.applied.length : listOps.length;
        const refused = Array.isArray(reply?.rejected) ? reply.rejected.length : 0;
        report.lists.push(listId);
        report.sent += applied;
        report.refused += refused;
        // Someone who can no longer edit the list gets nothing applied and no refusals.
        report.lost += Math.max(0, listOps.length - applied - refused);
      } catch (error) {
        if (FINAL.has(Number(error?.status))) report.lost += listOps.length;
        else finished = false;
      }
    }
    if (finished) finished = await deleteDatabase();
  }
  if (finished && store) {
    try {
      for (const key of KEYS) store.removeItem(key);
      for (let index = store.length - 1; index >= 0; index -= 1) {
        const key = store.key(index);
        if (key?.startsWith(TYPE_PREFIX)) store.removeItem(key);
      }
    } catch {
      // Storage blocked: nothing left to move anyway.
    }
  }
  report.finished = finished;
  return report;
}
