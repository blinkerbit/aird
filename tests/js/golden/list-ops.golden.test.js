// Golden: list sync (collab/blocks) as main has it: markdown in and out, every
// reducer action and the sync ops it produces, the hybrid clock, order keys,
// block normalising, the sync request, and the IndexedDB layout. See golden.js.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { golden, seededRandom } from './golden.js';

const START = Date.UTC(2026, 11, 9, 8, 0, 0);
const MARKDOWN = [
  '- [ ] Buy milk',
  '  - [x] Check the fridge',
  '\t\t- [ ] Two tabs deep',
  '* Bread',
  '• Eggs, the brown ones',
  '',
  'Plain note with **stars** and a #tag',
  '    - [X] four spaces',
].join('\r\n');

let now;

function advance(ms = 1000) {
  now += ms;
  vi.setSystemTime(now);
}

beforeEach(() => {
  now = START;
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  let n = 0;
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`);
  vi.spyOn(Math, 'random').mockImplementation(seededRandom(11));
  globalThis.indexedDB = new IDBFactory();
  globalThis.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

async function blocks() {
  const [reducer, markdown, hlc, order, types] = await Promise.all([
    import('/static/js/collab/blocks/list-reducer.js'),
    import('/static/js/collab/blocks/markdown-io.js'),
    import('/static/js/collab/blocks/hlc.js'),
    import('/static/js/collab/blocks/order-key.js'),
    import('/static/js/collab/blocks/types.js'),
  ]);
  return { ...reducer, ...markdown, ...hlc, ...order, ...types };
}

describe('list sync, as main has it', () => {
  it('reads and writes markdown', async () => {
    const { parseMarkdown, toMarkdown } = await blocks();
    const items = parseMarkdown(MARKDOWN, 'L1');
    golden('lists-markdown', { items, markdown: toMarkdown('Groceries', items), untitled: toMarkdown('', items.slice(0, 2)) });
  });

  it('turns each edit into the same state and sync ops', async () => {
    const { parseMarkdown, listReducer, opsFromTransition, HybridClock } = await blocks();
    const clock = new HybridClock();
    let state = { items: parseMarkdown(MARKDOWN, 'L1'), activeItemId: null, cursorPosition: 0 };
    const [milk, fridge, deep, bread, eggs, note] = state.items.map((item) => item.id);
    const steps = [
      { type: 'UPDATE_CONTENT', payload: { itemId: milk, content: 'Buy oat milk' } },
      { type: 'TOGGLE_CHECKBOX', payload: { itemId: milk } },
      { type: 'TOGGLE_CHECKBOX', payload: { itemId: bread } },
      { type: 'CONVERT_TYPE', payload: { itemId: bread, newType: 'todo' } },
      { type: 'CONVERT_TYPE', payload: { itemId: eggs, newType: 'note', depth: 9 } },
      { type: 'INDENT_ITEM', payload: { itemId: bread } },
      { type: 'INDENT_ITEM', payload: { itemId: milk } },
      { type: 'OUTDENT_ITEM', payload: { itemId: deep } },
      { type: 'REORDER', payload: { itemId: eggs, direction: 'up' } },
      { type: 'REORDER', payload: { itemId: note, direction: 'down' } },
      { type: 'INSERT_EMPTY', payload: { afterId: fridge } },
      { type: 'INSERT_EMPTY', payload: { afterId: null, type: 'checkbox', depth: 2 } },
      { type: 'SPLIT_ITEM', payload: { itemId: note, splitIndex: 5 } },
      { type: 'MERGE_PREV', payload: { itemId: fridge } },
      { type: 'TOGGLE_COLLAPSE', payload: { itemId: milk } },
      { type: 'SET_TAGS', payload: { itemId: milk, tags: ['shop', 'weekly'] } },
      { type: 'DELETE_ITEM', payload: { itemId: deep } },
      { type: 'DELETE_ITEM', payload: { itemId: milk } },
      { type: 'NO_SUCH_ACTION', payload: {} },
      { type: 'REPLACE', payload: { items: state.items.slice(0, 2), cursorPosition: 3 } },
    ];
    const record = [];
    for (const action of steps) {
      advance();
      const before = state.items;
      state = listReducer(state, action);
      record.push({ action: action.type, state, ops: opsFromTransition(before, state.items, 'ana:k3y', clock, 'L1') });
    }
    golden('lists-reducer', record);
  });

  it('keeps the clock, order keys and block shapes', async () => {
    const { HybridClock, parseHlc, hlcCmp, midOrder, blockType, normalizeBlock, fromApiList } = await blocks();
    const clock = new HybridClock();
    const ticks = [clock.tick(), clock.tick()];
    advance(5);
    ticks.push(clock.tick());
    ticks.push(clock.receive(`${String(now + 60000).padStart(13, '0')}:000004`));
    ticks.push(clock.receive(`${String(now - 60000).padStart(13, '0')}:000009`));
    ticks.push(clock.receive(clock.format()));
    advance(120000);
    ticks.push(clock.receive('garbage'), clock.tick());
    const stamps = ['', 'x', '1:2', '0000000000001:000002', '0000000000001:000010', '0000000000002:000000'];
    golden('lists-clock-order-types', {
      ticks,
      parsed: stamps.map(parseHlc),
      compared: stamps.flatMap((a) => stamps.map((b) => hlcCmp(a, b))),
      orders: [
        midOrder(null, null),
        midOrder('1', null),
        midOrder('1', '2'),
        midOrder('1#abc', '1.5#def'),
        midOrder('2', '1'),
        midOrder('0.1', '0.1000000000000001'),
        midOrder('x', 'y'),
      ],
      blockTypes: ['checkbox', 'CHECK', ' todo ', 'bullet', 'paragraph', 'note', 'text', 'heading', '', null].map((raw) => blockType(raw)),
      paragraphFallback: blockType('heading', 'paragraph'),
      normalized: [
        normalizeBlock({ id: 7, list_id: 'L9', kind: 'note', text: 'old', order_key: '3#a', depth: 9, done: 1, collapsed: true, labels: ['a'], event_count: '2', can_edit: false, version: '4' }),
        normalizeBlock({ id: 'b2', type: 'bullet', content: '', members: ['ana', null, 'bo'], isChecked: 0, createdAt: 5, updatedAt: 6 }, 'L2'),
        normalizeBlock(null, 'L3'),
      ],
      fromApi: fromApiList({ id: 'L4', items: [{ id: 'x', content: 'hi' }] }),
      fromNothing: fromApiList(null),
    });
  });

  it('sends the same sync request and stores the same records', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      const list = { id: 'L1', items: [{ id: 'b1', content: 'from server', order: '1#aa', type: 'checkbox', done: true }] };
      return new Response(JSON.stringify({ tip_hlc: '0001765267200000:000003', list, applied: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));
    const { makeActorId, enqueueAndSync } = await import('/static/js/collab/blocks/sync-client.js');
    const actor = makeActorId('ana');
    const op = {
      opId: 'op-1',
      blockId: 'b1',
      actorId: actor,
      hlcTimestamp: '0001765267200000:000001',
      action: 'UPDATE_CONTENT',
      payload: { content: 'from me' },
    };
    const result = await enqueueAndSync('L1', [op], { actorId: actor });
    const second = await enqueueAndSync('L1', [], { actorId: actor });
    const stored = await dumpDatabase('aird-list-blocks');
    vi.unstubAllGlobals();
    // Not pinned: on main saveBlocks() resets the stored sync tip, so the next
    // sync asks for everything again. The Lists work fixes that on purpose.
    const tipBug = 'not pinned: saveBlocks() resets the sync tip';
    const requests = calls.map(({ url, method, body }) => ({ url: url.replace(/[?&]_=\d+/, ''), method, body }));
    requests.slice(1).forEach((request) => {
      request.body.since_hlc = tipBug;
    });
    stored.stores.meta.records = stored.stores.meta.records.map((row) => ({ ...row, tipHlc: tipBug }));
    golden('lists-sync', {
      actor,
      actorKey: globalThis.localStorage.getItem('aird-list-actor'),
      requests,
      result: { ...result, clock: typeof result.clock },
      secondTip: second.tipHlc,
      stored,
    });
  });
});

/** Every store of an IndexedDB database: key path, indexes and records. */
async function dumpDatabase(name) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const out = { version: db.version, stores: {} };
  for (const storeName of [...db.objectStoreNames].sort()) {
    const store = db.transaction(storeName, 'readonly').objectStore(storeName);
    const records = await new Promise((resolve) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
    });
    out.stores[storeName] = {
      keyPath: store.keyPath,
      indexes: [...store.indexNames].sort().map((index) => ({ name: index, keyPath: store.index(index).keyPath, unique: store.index(index).unique })),
      records,
    };
  }
  db.close();
  return out;
}
