// The one send path (chat screen, dock and in-call chat share it).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptText, hasConversationKey, ensureConversationKey, requestKeyShare } from '@lib/legacy/chat/e2e';
import { conv, sealed } from '../test-fixtures';
import { chatApi, uploadAttachments } from './api';
import { setDecryptUser, texts } from './decrypt';
import { retryLocal, sendFiles, sendRead, sendText, sendTyping, SendError } from './send';
import { applyFrame, conversations, me, openThread, thread } from './store';

const socket = { open: true, sent: [] as Record<string, unknown>[] };

vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    isOpen: () => socket.open,
    send: (frame: Record<string, unknown>) => {
      if (!socket.open) return false;
      socket.sent.push(frame);
      return true;
    },
    subscribe: () => () => undefined,
    whenOpen: () => Promise.resolve(socket.open),
    wake: () => undefined,
  }),
}));
vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => true,
  initE2E: vi.fn(() => Promise.resolve({})),
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  hasConversationKey: vi.fn(() => true),
  ensureConversationKey: vi.fn(() => Promise.resolve(null)),
  requestKeyShare: vi.fn(),
  encryptText: vi.fn((_conv: string, text: string) => Promise.resolve({ v: 1, iv: 'iv', ct: `sealed:${text}` })),
  decryptText: vi.fn((_conv: string, envelope: { ct: string }) => Promise.resolve(envelope.ct.replace('sealed:', ''))),
  mentionsIn: vi.fn(() => []),
}));
const bigUploads: { file: File; folder: string; name?: string }[] = [];
vi.mock('@lib/legacy/transfers', async () => {
  const { signal } = await import('@preact/signals');
  const transfers = signal<readonly Record<string, unknown>[]>([]);
  return {
    transfers,
    tracker: { cancelTransfer: vi.fn() },
    loadTransfers: () =>
      Promise.resolve({
        applyStrategy: () => true,
        upload: (item: { file: File; folder: string; name?: string }) => {
          bigUploads.push(item);
          transfers.value = [{ id: 1, direction: 'upload', where: item.folder, name: item.name, loaded: item.file.size / 2, status: 'active' }];
          return Promise.resolve('done');
        },
      }),
  };
});
vi.mock('@engine', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getEngine: () => ({ http: { get: () => Promise.resolve({ profile: 'open', directUploadMaxBytes: 100 * 1024 * 1024 }) } }),
}));
vi.mock('./api', () => ({
  chatApi: { sendText: vi.fn(), messages: vi.fn(), read: vi.fn(() => Promise.resolve({})), conversations: vi.fn() },
  uploadAttachments: vi.fn(),
}));

let seq = 0;
async function openConv(): Promise<string> {
  seq += 1;
  const id = `s${seq}`;
  conversations.value = [...conversations.value, conv(id)];
  vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages: [], pins: [], receipts: [] });
  await openThread(id);
  return id;
}

describe('sending', () => {
  beforeEach(() => {
    me.value = 'ana';
    setDecryptUser('ana');
    socket.open = true;
    socket.sent = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('encrypts and sends over the socket in the old frame, settled by the echo', async () => {
    const id = await openConv();
    await sendText(id, { body: 'hello', replyTo: 'm9' });
    expect(socket.sent).toEqual([{ type: 'chat_send', conversation_id: id, e2e: { v: 1, iv: 'iv', ct: 'sealed:hello' }, mentions: [], reply_to_id: 'm9' }]);
    expect(thread(id).local.value).toMatchObject([{ kind: 'text', body: 'hello', state: 'sending', via: 'ws' }]);
    applyFrame({ type: 'chat_message', conversation_id: id, message: sealed('m10', id, 'ana', { metadata: { e2e: { v: 1, iv: 'iv', ct: 'sealed:hello' } } }) });
    await vi.waitFor(() => expect(thread(id).local.value).toEqual([]));
    expect(texts.value.get('m10')?.body).toBe('hello');
  });

  it('falls back to HTTP when the socket is closed', async () => {
    socket.open = false;
    const id = await openConv();
    vi.mocked(chatApi.sendText).mockResolvedValueOnce({ message: sealed('m1', id, 'ana') });
    await sendText(id, { body: 'over http' });
    expect(chatApi.sendText).toHaveBeenCalledWith(id, { e2e: { v: 1, iv: 'iv', ct: 'sealed:over http' }, mentions: [] });
    expect(thread(id).local.value).toEqual([]);
    expect(thread(id).messages.value.map((m) => m.id)).toEqual(['m1']);
    expect(texts.value.get('m1')?.body).toBe('over http');
  });

  it('waits for the key, asks members for it, then offers Retry', async () => {
    vi.useFakeTimers();
    vi.mocked(hasConversationKey).mockReturnValue(false);
    const id = await openConv();
    const sending = sendText(id, { body: 'secret' }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(requestKeyShare).toHaveBeenCalledWith(id);
    expect(thread(id).local.value[0]?.waitingForKey).toBe(true);
    await vi.advanceTimersByTimeAsync(13_000);
    const error = await sending;
    expect(error).toBeInstanceOf(SendError);
    expect((error as SendError).reason).toBe('no-key');
    const failed = thread(id).local.value[0];
    expect(failed?.state).toBe('failed');
    vi.mocked(hasConversationKey).mockReturnValue(true);
    await retryLocal(id, failed?.id ?? '');
    expect(socket.sent.at(-1)).toMatchObject({ type: 'chat_send', conversation_id: id });
    expect(thread(id).local.value[0]?.state).toBe('sending');
  });

  it('marks a send the echo never settles as not sent', async () => {
    vi.useFakeTimers();
    const id = await openConv();
    vi.mocked(chatApi.messages).mockResolvedValue({ messages: [], pins: [], receipts: [] });
    await sendText(id, { body: 'lost' });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(chatApi.messages).toHaveBeenCalledWith(id, { limit: 50 });
    expect(thread(id).local.value[0]).toMatchObject({ state: 'failed' });
  });

  it('uploads files with an encrypted caption, and gives them back when it fails', async () => {
    const id = await openConv();
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    vi.mocked(uploadAttachments).mockImplementationOnce((_id, options) => {
      options.onProgress?.(0.5);
      expect(thread(id).local.value[0]?.progress).toBe(0.5);
      return Promise.resolve(sealed('m1', id, 'ana'));
    });
    vi.mocked(chatApi.messages).mockResolvedValue({ messages: [], pins: [], receipts: [] });
    await sendFiles(id, { files: [file], sourcePaths: ['docs/b.pdf'], caption: 'see' });
    expect(vi.mocked(uploadAttachments).mock.calls[0]?.[1]).toMatchObject({ files: [file], sourcePaths: ['docs/b.pdf'], e2e: { ct: 'sealed:see' }, voice: false });
    expect(thread(id).local.value).toEqual([]);
    vi.mocked(uploadAttachments).mockRejectedValueOnce(new Error('too big'));
    await expect(sendFiles(id, { files: [file] })).rejects.toThrow('too big');
    expect(thread(id).local.value).toEqual([]);
    vi.mocked(uploadAttachments).mockRejectedValueOnce(new DOMException('stopped', 'AbortError'));
    await expect(sendFiles(id, { files: [file] })).resolves.toBeUndefined();
  });

  it('sends a file over the one-request limit in parts first, then attaches it from where it landed', async () => {
    const id = await openConv();
    const big = new File(['x'], 'film.mp4', { type: 'video/mp4' });
    Object.defineProperty(big, 'size', { value: 149 * 1024 * 1024 });
    const small = new File(['x'], 'note.txt', { type: 'text/plain' });
    vi.mocked(uploadAttachments).mockClear();
    vi.mocked(uploadAttachments).mockImplementationOnce(() => Promise.resolve(sealed('m2', id, 'ana')));
    vi.mocked(chatApi.messages).mockResolvedValue({ messages: [], pins: [], receipts: [] });
    await sendFiles(id, { files: [big, small] });
    expect(bigUploads).toHaveLength(1);
    expect(bigUploads[0]).toMatchObject({ file: big, name: 'film.mp4' });
    expect(bigUploads[0]?.folder).toMatch(new RegExp(`^\\.aird-chats/c/${id}/`));
    expect(vi.mocked(uploadAttachments).mock.calls[0]?.[1]).toMatchObject({ files: [small], sourcePaths: [`${bigUploads[0]?.folder}/film.mp4`] });
  });

  it('says "typing" at most every 2.5 s and reads once per message', async () => {
    const id = await openConv();
    sendTyping(id);
    sendTyping(id);
    expect(socket.sent.filter((f) => f['type'] === 'chat_typing')).toHaveLength(1);
    conversations.value = [conv(id, { unread: 4 })];
    sendRead(id, 'm5', true);
    expect(conversations.value[0]?.unread).toBe(0);
    sendRead(id, 'm5', true);
    expect(socket.sent.filter((f) => f['type'] === 'chat_read')).toEqual([{ type: 'chat_read', conversation_id: id, message_id: 'm5', decrypted: true }]);
    socket.open = false;
    sendRead(id, 'm6', false);
    expect(chatApi.read).toHaveBeenCalledWith(id, 'm6', false);
  });

  it("says \"typing\" again after a send, since the others drop it when the message arrives", async () => {
    const id = await openConv();
    vi.useFakeTimers();
    sendTyping(id);
    await sendText(id, { body: 'first' });
    vi.advanceTimersByTime(1500);
    sendTyping(id);
    sendTyping(id);
    expect(socket.sent.map((f) => f['type'])).toEqual(['chat_typing', 'chat_send', 'chat_typing']);
  });

  it('waits out the server\'s 0.8 s gap instead of losing a "typing" typed straight after a send', async () => {
    const id = await openConv();
    vi.useFakeTimers();
    sendTyping(id);
    await sendText(id, { body: 'first' });
    sendTyping(id);
    expect(socket.sent.map((f) => f['type'])).toEqual(['chat_typing', 'chat_send']);
    vi.advanceTimersByTime(999);
    expect(socket.sent).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(socket.sent.map((f) => f['type'])).toEqual(['chat_typing', 'chat_send', 'chat_typing']);
  });

  it('drops a waiting "typing" when the message goes first, so it never shows after it', async () => {
    const id = await openConv();
    vi.useFakeTimers();
    sendTyping(id);
    await sendText(id, { body: 'one' });
    sendTyping(id);
    await sendText(id, { body: 'two' });
    vi.advanceTimersByTime(3000);
    expect(socket.sent.map((f) => f['type'])).toEqual(['chat_typing', 'chat_send', 'chat_send']);
  });

  it('tries again on the next keystroke when a "typing" could not be sent', async () => {
    const id = await openConv();
    socket.open = false;
    sendTyping(id);
    socket.open = true;
    sendTyping(id);
    sendTyping(id);
    expect(socket.sent.filter((f) => f['type'] === 'chat_typing')).toHaveLength(1);
  });

  it('never fetches the key before trying (the dock did, on every message)', async () => {
    const id = await openConv();
    await sendText(id, { body: 'quick' });
    expect(ensureConversationKey).not.toHaveBeenCalled();
    expect(encryptText).toHaveBeenCalledWith(id, 'quick');
  });
});
