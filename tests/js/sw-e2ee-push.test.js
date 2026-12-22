// The service worker opening sealed push text (aird/static/js/sw-e2ee-push.js,
// docs/e2ee-format.md §8): with the push key lib/e2ee keeps in IndexedDB
// 'aird-e2ee' spaceKeys, checked against B's test vector, and the general
// fallback whenever it can't.
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(path.join(here, '../../web/src/lib/e2ee/vectors.json'), 'utf8'));
const { space, sub, push } = vectors.epoch;
const sealed = push.sealed;

function fromB64u(text) {
  return Uint8Array.from(Buffer.from(text, 'base64url'));
}

/** The push key as lib/e2ee keeps it: AES-GCM, decrypt only, not extractable. */
async function pushKey() {
  return crypto.subtle.importKey('raw', fromB64u(sub.push), { name: 'AES-GCM' }, false, ['decrypt']);
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Makes 'aird-e2ee' the way lib/e2ee's store.ts does (version 1, the stores it reads). */
async function makeDatabase(entries) {
  const open = indexedDB.open('aird-e2ee', 1);
  open.onupgradeneeded = () => {
    const db = open.result;
    db.createObjectStore('device');
    db.createObjectStore('spaceKeys');
    db.createObjectStore('pins');
    db.createObjectStore('search', { keyPath: 'k' });
  };
  const db = await request(open);
  const tx = db.transaction('spaceKeys', 'readwrite');
  for (const entry of entries) tx.objectStore('spaceKeys').put(entry, `${entry.space}|${entry.epoch}`);
  await new Promise((resolve) => { tx.oncomplete = resolve; });
  db.close();
}

async function databaseNames() {
  return (await indexedDB.databases()).map((item) => item.name);
}

async function loadOpener() {
  vi.resetModules();
  delete globalThis.airdE2EEPush;
  await import('/static/js/sw-e2ee-push.js');
  return globalThis.airdE2EEPush;
}

const fallback = { title: 'Aird', body: 'A list reminder is due', url: '/notifications', tag: 'aird-n-list:abc:remind', kind: 'collab' };

beforeEach(async () => {
  await request(indexedDB.deleteDatabase('aird-e2ee'));
});

afterEach(() => {
  delete globalThis.airdE2EEPush;
});

describe('opening sealed push text', () => {
  it('opens the test vector with the kept push key', async () => {
    await makeDatabase([{ space, epoch: 2, push: await pushKey(), keyCt: { iv: '', ct: '' }, at: 1 }]);
    const opener = await loadOpener();
    expect(await opener.openText(sealed)).toEqual(push.text);
    const data = await opener.open({ ...fallback, sender: 'Aird', preview: 'A list reminder is due', e2e: sealed });
    expect(data).toMatchObject({ title: 'Reminder', body: 'Buy milk', sender: 'Reminder', preview: 'Buy milk', url: '/lists/abc', e2eOpened: true });
    expect(data.tag).toBe(fallback.tag);
  });

  it('keeps the fallback without a key for that epoch, without the database, or for a changed payload', async () => {
    let opener = await loadOpener();
    expect(await opener.open({ ...fallback, e2e: sealed })).toEqual({ ...fallback, e2e: sealed });
    // Opening must not create the database: lib/e2ee makes it, with its stores.
    expect(await databaseNames()).not.toContain('aird-e2ee');

    await makeDatabase([{ space, epoch: 1, push: await pushKey(), keyCt: { iv: '', ct: '' }, at: 1 }]);
    opener = await loadOpener();
    expect(await opener.open({ ...fallback, e2e: sealed })).toMatchObject({ title: 'Aird', body: 'A list reminder is due' });

    await request(indexedDB.deleteDatabase('aird-e2ee'));
    await makeDatabase([{ space, epoch: 2, push: await pushKey(), keyCt: { iv: '', ct: '' }, at: 1 }]);
    const tampered = { ...sealed, ct: `${sealed.ct.slice(0, -2)}AA` };
    expect(await opener.open({ ...fallback, e2e: tampered })).toMatchObject({ title: 'Aird' });
    const otherSpace = { ...sealed, space: 'list:abd' };
    expect(await opener.open({ ...fallback, e2e: otherSpace })).toMatchObject({ title: 'Aird' });
  });

  it('refuses shapes that are not a sealed push, and plain payloads pass through', async () => {
    const opener = await loadOpener();
    expect(opener.check({ ...sealed, v: 2 })).toBeNull();
    expect(opener.check({ ...sealed, e: 0 })).toBeNull();
    expect(opener.check({ ...sealed, space: 'no space' })).toBeNull();
    expect(opener.check({ ...sealed, iv: 'short' })).toBeNull();
    expect(opener.check(sealed)).not.toBeNull();
    const plain = { title: 'Asha', body: 'Lunch?' };
    expect(await opener.open(plain)).toBe(plain);
  });

  it('never opens a url off this site', async () => {
    await makeDatabase([{ space, epoch: 2, push: await pushKey(), keyCt: { iv: '', ct: '' }, at: 1 }]);
    const opener = await loadOpener();
    const sealKey = await crypto.subtle.importKey('raw', fromB64u(sub.push), { name: 'AES-GCM' }, false, ['encrypt']);
    const iv = new Uint8Array(12).fill(7);
    const text = JSON.stringify({ body: 'x', title: 'y', url: '//evil.example' });
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`aird-e2ee/v1/push|${space}|2`) },
      sealKey,
      new TextEncoder().encode(text),
    ));
    const e2e = { v: 1, space, e: 2, iv: Buffer.from(iv).toString('base64url'), ct: Buffer.from(ct).toString('base64url') };
    const data = await opener.open({ ...fallback, e2e });
    expect(data).toMatchObject({ title: 'y', body: 'x', url: '/notifications' });
  });
});

describe('sw.js shows the opened text', () => {
  let handlers;

  beforeEach(async () => {
    await makeDatabase([{ space, epoch: 2, push: await pushKey(), keyCt: { iv: '', ct: '' }, at: 1 }]);
    await loadOpener();
    handlers = {};
    vi.stubGlobal('Notification', { maxActions: 2 });
    globalThis.registration = { showNotification: vi.fn(async () => undefined), getNotifications: vi.fn(async () => []) };
    globalThis.clients = { matchAll: vi.fn(async () => []), openWindow: vi.fn(async () => null), claim: vi.fn() };
    const spy = vi.spyOn(globalThis, 'addEventListener').mockImplementation((type, listener) => {
      handlers[type] = listener;
    });
    await import('/static/js/sw.js');
    spy.mockRestore();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete globalThis.registration;
    delete globalThis.clients;
  });

  async function pushEvent(payload) {
    let pending;
    handlers.push({ data: { json: () => payload, text: () => JSON.stringify(payload) }, waitUntil: (value) => { pending = value; } });
    await pending;
  }

  it('a sealed collab push shows the detailed text, and the fallback without the key', async () => {
    await pushEvent({ ...fallback, sender: 'Aird', preview: 'A list reminder is due', conversation_id: '', notify_id: 'n1', e2e: sealed });
    const [title, note] = globalThis.registration.showNotification.mock.calls.at(-1);
    expect(title).toBe('Reminder');
    expect(note.body).toBe('Buy milk');
    expect(note.data.url).toBe('/lists/abc');

    await pushEvent({ ...fallback, sender: 'Aird', preview: 'A list reminder is due', conversation_id: '', notify_id: 'n2', e2e: { ...sealed, e: 3 } });
    const [title2, note2] = globalThis.registration.showNotification.mock.calls.at(-1);
    expect(title2).toBe('Aird');
    expect(note2.body).toBe('A list reminder is due');
  });

  it('a sealed v2 payload is opened too', async () => {
    await pushEvent({ v: 2, notifyId: 'n3', title: 'Aird', body: 'A list reminder is due', url: '/notifications', e2e: sealed });
    const [title, note] = globalThis.registration.showNotification.mock.calls.at(-1);
    expect(title).toBe('Reminder');
    expect(note.body).toBe('Buy milk');
    expect(note.data.url).toBe('/lists/abc');
  });
});
