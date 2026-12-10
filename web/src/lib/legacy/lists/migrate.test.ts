// The old Lists page's leftovers: waiting edits go through the old sync
// route, pins come back, and the old storage goes only when nothing is left.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateOldLists } from '@legacy/collab/blocks/migrate.js';

interface Sent {
  readonly url: string;
  readonly body: { readonly actor_id: string; readonly since_hlc: string; readonly ops: readonly Record<string, unknown>[] };
}

const op = (listId: string, opId: string, content: string) => ({
  opId,
  listId,
  blockId: 'b1',
  actorId: 'ana:old',
  hlcTimestamp: '0001796900000000:0000:ana:old',
  action: 'UPDATE_CONTENT',
  payload: { content },
});

/** The old page's database (as aird/static/js/collab/blocks/local-db.js made it) with these ops in its queue. */
function seed(ops: readonly Readonly<Record<string, unknown>>[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('aird-list-blocks', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('blocks', { keyPath: 'id' }).createIndex('listId', 'listId', { unique: false });
      const queue = db.createObjectStore('ops', { keyPath: 'opId' });
      queue.createIndex('listId', 'listId', { unique: false });
      queue.createIndex('pending', 'pending', { unique: false });
      db.createObjectStore('meta', { keyPath: 'listId' });
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(['ops', 'blocks'], 'readwrite');
      for (const entry of ops) tx.objectStore('ops').put({ pending: 1, ...entry });
      tx.objectStore('blocks').put({ id: 'b1', listId: 'L1', content: 'Milk' });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error ?? new Error('seed'));
    };
    request.onerror = () => reject(request.error ?? new Error('open'));
  });
}

async function oldDatabaseExists(): Promise<boolean> {
  return (await indexedDB.databases()).some((db) => db.name === 'aird-list-blocks');
}

function refused(status: number): Error & { status: number } {
  return Object.assign(new Error('refused'), { status });
}

describe('old lists leftovers', () => {
  beforeEach(() => {
    localStorage.setItem('aird-list-actor', 'ana:old');
    localStorage.setItem('aird-list-pins', JSON.stringify({ lists: ['L1', 'L9'], tags: ['x'] }));
    localStorage.setItem('aird-lists-meta', '0');
    localStorage.setItem('aird-add-type:L1', 'bullet');
  });
  afterEach(async () => {
    localStorage.clear();
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase('aird-list-blocks');
      request.onsuccess = resolve;
      request.onerror = resolve;
      request.onblocked = resolve;
    });
  });

  it('sends waiting edits per list, hands back the pins, then clears everything', async () => {
    // o0 went out already (the old page marked it sent).
    await seed([{ ...op('L1', 'o0', 'Milk'), pending: 0 }, op('L1', 'o1', 'Oat milk'), op('L1', 'o2', 'Oat milk!'), op('L2', 'o3', 'Agenda')]);
    const sent: Sent[] = [];
    const report = await migrateOldLists({
      me: 'ana',
      post: (url, body) => {
        sent.push({ url, body: body as Sent['body'] });
        const ops = (body as Sent['body']).ops;
        return Promise.resolve({ applied: ops, rejected: [] });
      },
    });
    expect(sent.map((call) => call.url)).toEqual(['/api/lists/L1/sync', '/api/lists/L2/sync']);
    expect(sent[0]?.body.actor_id).toBe('ana:old');
    // Nothing comes back: the new page gets the list from the engine.
    expect(sent[0]?.body.since_hlc).toBe('~');
    expect(sent[0]?.body.ops.map((entry) => entry['opId'])).toEqual(['o1', 'o2']);
    expect(sent[0]?.body.ops[0]).not.toHaveProperty('pending');
    expect(report).toMatchObject({ lists: ['L1', 'L2'], sent: 3, refused: 0, lost: 0, pins: ['L1', 'L9'], finished: true });
    expect(await oldDatabaseExists()).toBe(false);
    expect(['aird-list-actor', 'aird-list-pins', 'aird-lists-meta', 'aird-add-type:L1'].map((key) => localStorage.getItem(key))).toEqual([null, null, null, null]);
  });

  it('keeps everything for a later visit when the server is out of reach', async () => {
    await seed([op('L1', 'o1', 'Oat milk')]);
    const report = await migrateOldLists({ me: 'ana', post: () => Promise.reject(refused(503)) });
    expect(report).toMatchObject({ sent: 0, lost: 0, finished: false });
    expect(await oldDatabaseExists()).toBe(true);
    expect(localStorage.getItem('aird-list-actor')).toBe('ana:old');
  });

  it('counts edits to lists that are gone, or no longer editable, as lost', async () => {
    await seed([op('L1', 'o1', 'Oat milk'), op('L2', 'o2', 'Agenda')]);
    const report = await migrateOldLists({
      me: 'ana',
      // L1 was deleted; on L2 ana can only read now (the server applies nothing).
      post: (url) => (url.includes('/L1/') ? Promise.reject(refused(404)) : Promise.resolve({ applied: [], rejected: [] })),
    });
    expect(report).toMatchObject({ lists: ['L2'], sent: 0, lost: 2, finished: true });
    expect(await oldDatabaseExists()).toBe(false);
  });

  it('does nothing in a browser that never had the old page', async () => {
    localStorage.clear();
    const report = await migrateOldLists({ me: 'ana', post: () => Promise.reject(new Error('unexpected')) });
    expect(report).toEqual({ lists: [], sent: 0, refused: 0, lost: 0, pins: [], finished: true });
  });
});
