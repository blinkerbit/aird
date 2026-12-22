// The one decrypt path (chat screen, dock, list previews and in-call chat).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptText, ensureConversationKey, requestKeyShare } from '@lib/legacy/chat/e2e';
import { conv, msg, sealed } from '../test-fixtures';
import { decryptMessages, decryptPreview, keyArrived, openSealedReactions, previews, setConversationNamer, setDecryptUser, textOf, texts } from './decrypt';
import { reactions } from '../e2ee/state';
import { dropOldStore, keepOldStore } from '../e2ee/old-store';
import { initE2E } from '@lib/legacy/chat/e2e';

vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => true,
  initE2E: vi.fn(() => Promise.resolve({})),
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  ensureConversationKey: vi.fn(() => Promise.resolve(null)),
  requestKeyShare: vi.fn(),
  decryptText: vi.fn(),
}));

const openAllReactions = vi.fn((_list: unknown) => Promise.resolve());
const openV1 = vi.fn((list: readonly { id: string }[]) => Promise.resolve({ done: new Map(list.map((m) => [m.id, 'via epoch 0'])), failed: [] }));
vi.mock('../e2ee/read', () => ({
  openAllReactions: (list: unknown) => openAllReactions(list),
  openV1: (list: readonly { id: string }[]) => openV1(list),
  noteOpenedV1: () => undefined,
}));
const shell = vi.hoisted((): { flags: Record<string, boolean> } => ({ flags: {} }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useMe: () => ({ user: { username: 'ana' }, flags: shell.flags, plugins: {} }),
}));

const info = { id: 'k1', members: [{ username: 'ana' }, { username: 'ben' }] };

describe('decrypting', () => {
  beforeEach(() => {
    setDecryptUser('ana');
    texts.value = new Map();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows plain messages as they are and waits for sealed ones', () => {
    expect(textOf(msg('m1', 'k1', 'ben', { body: 'hi' }))).toMatchObject({ body: 'hi', state: 'plain' });
    expect(textOf(sealed('m2', 'k1', 'ben'))).toMatchObject({ body: '', state: 'waiting' });
  });

  it('decrypts first and only fetches the key when that fails', async () => {
    vi.mocked(decryptText).mockResolvedValueOnce('one');
    await decryptMessages(info, [sealed('m1', 'k1', 'ben')]);
    expect(texts.value.get('m1')).toMatchObject({ body: 'one', state: 'ok' });
    expect(ensureConversationKey).not.toHaveBeenCalled();
    vi.mocked(decryptText).mockRejectedValueOnce(new Error('no key')).mockResolvedValueOnce('two');
    await decryptMessages(info, [sealed('m2', 'k1', 'ben')]);
    expect(ensureConversationKey).toHaveBeenCalledWith('k1', ['ana', 'ben']);
    expect(texts.value.get('m2')?.body).toBe('two');
  });

  it('asks for the key, retries, and tries again when a member shares it', async () => {
    vi.useFakeTimers();
    vi.mocked(decryptText).mockRejectedValue(new Error('no key'));
    await decryptMessages(info, [sealed('m3', 'k1', 'ben')]);
    expect(texts.value.get('m3')?.state).toBe('failed');
    expect(requestKeyShare).toHaveBeenCalledWith('k1');
    vi.mocked(decryptText).mockResolvedValue('three');
    keyArrived(info);
    await vi.advanceTimersByTimeAsync(10);
    expect(texts.value.get('m3')).toMatchObject({ body: 'three', state: 'ok' });
  });

  it('never blanks text that already showed when an edit fails to decrypt', async () => {
    vi.mocked(decryptText).mockResolvedValueOnce('first');
    const m = sealed('m4', 'k1', 'ben');
    await decryptMessages(info, [m]);
    vi.mocked(decryptText).mockRejectedValue(new Error('no key'));
    await decryptMessages(info, [{ ...m, edited_at: '2026-12-01T11:00:00Z' }]);
    expect(texts.value.get('m4')).toMatchObject({ body: 'first', state: 'ok' });
  });

  it('decrypts list previews once per update', async () => {
    vi.mocked(decryptText).mockResolvedValue('preview');
    const c = conv('k2', { last_e2e: { v: 1, iv: 'iv', ct: 'x' } });
    await decryptPreview(c);
    await decryptPreview(c);
    expect(previews.value.get('k2')?.text).toBe('preview');
    expect(decryptText).toHaveBeenCalledTimes(1);
  });
});

describe('sealed reactions in end-to-end chats', () => {
  const SEALED = `e2e1.2.${'A'.repeat(16)}.${'B'.repeat(40)}`;

  beforeEach(() => {
    openAllReactions.mockClear();
    reactions.value = new Map();
  });

  it('opens them on old plain messages too, not only on version 2 ones', async () => {
    const old = msg('m9', 'k1', 'ana', { body: 'plain from before', reactions: [{ emoji: SEALED, username: 'ben' }] });
    await decryptMessages(info, [old]);
    await vi.waitFor(() => expect(openAllReactions).toHaveBeenCalledWith([old]));
  });

  it('opens a reaction that arrived live, once', async () => {
    const live = msg('m10', 'k1', 'ana', { reactions: [{ emoji: SEALED, username: 'ben' }, { emoji: '👍', username: 'ana' }] });
    openSealedReactions([live]);
    await vi.waitFor(() => expect(openAllReactions).toHaveBeenCalledTimes(1));
    reactions.value = new Map([[SEALED, '🎉']]);
    openSealedReactions([live]);
    openSealedReactions([msg('m11', 'k1', 'ana', { reactions: [{ emoji: '👍', username: 'ben' }] })]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openAllReactions).toHaveBeenCalledTimes(1);
  });
});

describe('once the old chat store is gone', () => {
  afterEach(() => {
    shell.flags = {};
    keepOldStore();
    setConversationNamer(() => '', () => false);
  });

  it("opens old messages of an end-to-end chat through epoch 0, without starting the old engine", async () => {
    shell.flags = { e2ee: true };
    setDecryptUser('ana');
    texts.value = new Map();
    await dropOldStore('ana');
    setConversationNamer(() => 'Ben', (id) => id === 'k1');
    vi.mocked(initE2E).mockClear();
    vi.mocked(decryptText).mockClear();
    await decryptMessages(info, [sealed('m20', 'k1', 'ben')]);
    expect(texts.value.get('m20')).toMatchObject({ body: 'via epoch 0', state: 'ok' });
    expect(initE2E).not.toHaveBeenCalled();
    expect(decryptText).not.toHaveBeenCalled();
    // A plain chat still needs the old engine: it may come back.
    vi.mocked(decryptText).mockResolvedValueOnce('plain chat');
    await decryptMessages({ id: 'k2', members: info.members }, [sealed('m21', 'k2', 'ben')]);
    expect(texts.value.get('m21')).toMatchObject({ body: 'plain chat' });
    expect(initE2E).toHaveBeenCalled();
  });
});
