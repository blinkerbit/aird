// The old chat engine's store (IndexedDB 'aird-chat-e2e') goes once every
// chat is end to end, and on sign-out; while it is gone the old engine isn't
// started; a plain chat brings it back.
import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conv } from '../test-fixtures';
import { conversations, listStatus } from '../data/store';
import { deleteOldStore, dropOldStore, keepOldStore, OLD_DB, oldStoreGone } from './old-store';
import { keysState } from './state';
import { forgetTidied, noteTidied } from './tidied';

interface Sig<T> {
  value: T;
  peek: () => T;
}
const fakeLib = vi.hoisted((): { state: Sig<string> | null; deviceId: Sig<string | null> | null } => ({ state: null, deviceId: null }));
vi.mock('@lib/e2ee', () => ({
  get e2ee() {
    return { state: fakeLib.state, deviceId: fakeLib.deviceId };
  },
}));
vi.mock('@lib/legacy/chat/e2e', () => ({
  blockKeyExport: vi.fn(),
  initE2E: vi.fn(() => Promise.resolve()),
  hasStoredIdentity: vi.fn(() => Promise.resolve(true)),
  firstKeyMayStart: vi.fn(),
  isEnvelope: () => false,
  ensureConversationKey: vi.fn(),
  rawConversationKey: vi.fn(),
}));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useMe: () => ({ user: { username: 'ana' }, flags: { e2ee: true }, plugins: {} }),
}));

/** The old engine's store as chat-e2e.js makes it. */
function makeOldStore(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OLD_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('identity');
      request.result.createObjectStore('convKeys');
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(new Error('could not make the old store'));
  });
}

async function exists(): Promise<boolean> {
  return (await indexedDB.databases()).some((d) => d.name === OLD_DB);
}

beforeEach(async () => {
  keepOldStore();
  forgetTidied();
  await makeOldStore();
});

afterEach(async () => {
  keepOldStore();
  conversations.value = [];
  listStatus.value = 'idle';
  keysState.value = 'disabled';
  await deleteOldStore();
});

describe('the old chat store', () => {
  it('is deleted and marked gone for the person', async () => {
    expect(await exists()).toBe(true);
    await dropOldStore('ana');
    expect(await exists()).toBe(false);
    expect(oldStoreGone('ana')).toBe(true);
    expect(oldStoreGone('ben')).toBe(false);
    keepOldStore();
    expect(oldStoreGone('ana')).toBe(false);
  });

  it("is marked under the key chat-e2e.js reads before it starts itself (aird/static/js/chat-e2e.js storeGoneFor)", async () => {
    await dropOldStore('ana');
    expect(localStorage.getItem('aird.next.aird.chat.e2ee.oldStoreGone')).toBe(JSON.stringify('ana'));
  });

  it('goes once every chat is end to end and tidied, and comes back with a plain chat', async () => {
    const { settleOldStore } = await import('./runtime');
    keysState.value = 'on';
    listStatus.value = 'ready';
    conversations.value = [conv('c1', { e2ee: 'e2e' }), conv('c2', { peer_username: 'cleo' })];
    noteTidied('c1');
    await settleOldStore('ana');
    expect(await exists()).toBe(true);
    expect(oldStoreGone('ana')).toBe(false);
    conversations.value = [conv('c1', { e2ee: 'e2e' }), conv('c2', { peer_username: 'cleo', e2ee: 'e2e' })];
    await settleOldStore('ana');
    // Not tidied yet: the server may still hold its old key copies.
    expect(await exists()).toBe(true);
    noteTidied('c2');
    await settleOldStore('ana');
    expect(await exists()).toBe(false);
    expect(oldStoreGone('ana')).toBe(true);
    // Someone new who isn't on: a plain chat needs the old engine again.
    conversations.value = [...conversations.value, conv('c3', { peer_username: 'dan' })];
    await settleOldStore('ana');
    expect(oldStoreGone('ana')).toBe(false);
  });

  it('goes when this device signs out or is removed, not when the server only says "disabled"', async () => {
    const { forgetLib, loadLib } = await import('./lib');
    forgetLib();
    const state = signal('on');
    const deviceId = signal<string | null>('d1');
    fakeLib.state = state;
    fakeLib.deviceId = deviceId;
    await loadLib();
    expect(keysState.value).toBe('on');
    // A refresh the server answered 404 or "disabled": the device stays, so does the store.
    state.value = 'disabled';
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await exists()).toBe(true);
    // Sign-out or removal: lib/e2ee clears this device.
    deviceId.value = null;
    await vi.waitFor(async () => expect(await exists()).toBe(false));
    expect(oldStoreGone('ana')).toBe(true);
    forgetLib();
  });

  it('is not made again by the always-on layer while it is gone', async () => {
    const legacy = await import('@lib/legacy/chat/e2e');
    await dropOldStore('ana');
    const { startAlways } = await import('../always/runtime');
    const stop = startAlways('ana');
    stop();
    expect(legacy.initE2E).not.toHaveBeenCalled();
    expect(legacy.hasStoredIdentity).not.toHaveBeenCalled();
    expect(legacy.firstKeyMayStart).toHaveBeenCalled();
  });
});
