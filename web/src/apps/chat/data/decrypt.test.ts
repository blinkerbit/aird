// The one decrypt path (chat screen, dock, list previews and in-call chat).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptText, ensureConversationKey, requestKeyShare } from '@lib/legacy/chat/e2e';
import { conv, msg, sealed } from '../test-fixtures';
import { decryptMessages, decryptPreview, keyArrived, previews, setDecryptUser, textOf, texts } from './decrypt';

vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => true,
  initE2E: vi.fn(() => Promise.resolve({})),
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  ensureConversationKey: vi.fn(() => Promise.resolve(null)),
  requestKeyShare: vi.fn(),
  decryptText: vi.fn(),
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
