// The old chat engine starts itself when its file loads (bootBackground): it
// loads or makes this person's key in IndexedDB 'aird-chat-e2e' and publishes
// it. Once every chat is end to end the new app deletes that store and marks
// it gone (web/src/apps/chat/e2ee/old-store.ts); then it must not start, or it
// makes the store again and publishes a new key on every page load (staging
// round 2: a PUT /api/chat/e2e/identity and /keys on each load).
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MARK = 'aird.next.aird.chat.e2ee.oldStoreGone';

async function stores() {
  return (await indexedDB.databases()).map((d) => d.name);
}

async function loadEngine() {
  vi.resetModules();
  delete globalThis.AirdChatE2E;
  await import('/static/js/chat-e2e.js');
  // bootBackground's init runs in the background: let it reach the network.
  await new Promise((resolve) => setTimeout(resolve, 200));
}

let calls;

beforeEach(() => {
  calls = [];
  globalThis.__AIRD_CHAT_USER__ = 'ana';
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url).split('?')[0]}`);
    return new Response(JSON.stringify({ backup: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  // A browser of its own for each test (the engine keeps its store open).
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  localStorage.removeItem(MARK);
  delete globalThis.__AIRD_CHAT_USER__;
  vi.unstubAllGlobals();
});

describe('the old chat engine on load', () => {
  it('starts while the store is needed: it makes its store and publishes its key', async () => {
    await loadEngine();
    await vi.waitFor(() => expect(calls).toContain('PUT /api/chat/e2e/keys'), { timeout: 5000 });
    expect(await stores()).toContain('aird-chat-e2e');
  });

  it("doesn't start once the store is gone for this person: no store, no new key", async () => {
    localStorage.setItem(MARK, JSON.stringify('ana'));
    await loadEngine();
    expect(calls).toEqual([]);
    expect(await stores()).not.toContain('aird-chat-e2e');
  });

  it('starts for someone else signed in on this browser', async () => {
    localStorage.setItem(MARK, JSON.stringify('ben'));
    await loadEngine();
    await vi.waitFor(() => expect(calls).toContain('PUT /api/chat/e2e/keys'), { timeout: 5000 });
  });
});
