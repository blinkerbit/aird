// End-to-end chat on the page, with a stand-in for lib/e2ee: the badge and the
// locked notice, nothing new with the flag off, sends going out as version 2
// with a sealed push (and the old way in plain chats), version 2 messages
// opened on the decrypt path, and the migration in batches of 50 that resumes
// where it stopped and is safe to run again. Wave 3: toasts opened from the
// sealed push, card titles sealed in the item's own space, the lock on the
// incoming-call popup, Blinks' replies sealed, and read-only copies sealed.
import { cleanup, render, screen } from '@testing-library/preact';
import { signal, type Signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeStatus } from '@kit/e2ee';
import type { Me } from '@contracts/wire.generated';
import type { MigrateContext } from '@lib/e2ee';
import { conv, member, msg } from '../test-fixtures';
import type { Conversation } from '../data/types';

const who: { me: Me | null } = { me: null };
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), useMe: () => who.me }));

function person(flags: Record<string, boolean>): Me {
  const me: unknown = { user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: {}, flags, mail: { primary: null, shared: [] }, build: 'test' };
  return me as Me;
}

// ---- the stand-in lib/e2ee: "sealing" is reversible base64 bound to space and field

const b64 = (text: string) => btoa(String.fromCodePoint(...new TextEncoder().encode(text))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.codePointAt(0) ?? 0));
const fakeSeal = (space: string, field: string, text: string) => `e2e1.1.AAAAAAAAAAAAAAAA.${b64([space, field, text, 'padding-padding'].join('|'))}`;
function fakeOpen(space: string, field: string, sealed: string): string {
  const [where, name, text] = unb64(sealed.split('.')[3] ?? '').split('|');
  if (where !== space || name !== field) throw Object.assign(new Error('wrong field'), { code: 'no_key' });
  return text ?? '';
}

interface FakeStatus {
  e2e: boolean;
  ready: boolean;
  waiting: string[];
  epoch: number;
  error?: string;
}
const spaces = new Map<string, { status: Signal<FakeStatus>; ensured: number }>();
function fakeSpace(id: string) {
  let entry = spaces.get(id);
  if (!entry) {
    entry = { status: signal<FakeStatus>({ e2e: false, ready: false, waiting: [], epoch: 0 }), ensured: 0 };
    spaces.set(id, entry);
  }
  const it = entry;
  return {
    id,
    status: it.status,
    epoch: 1,
    refresh: () => Promise.resolve(),
    ensure: () => {
      it.ensured += 1;
      if (it.status.value.ready) it.status.value = { ...it.status.value, e2e: true, epoch: 1 };
      return Promise.resolve(it.status.value.e2e);
    },
    seal: (field: string, text: string) => Promise.resolve(fakeSeal(id, field, text)),
    open: (field: string, sealed: string) => Promise.resolve(fakeOpen(id, field, sealed)),
    sealJSON: (field: string, value: unknown) => Promise.resolve(fakeSeal(id, field, JSON.stringify(value))),
    openJSON: (field: string, sealed: string) => Promise.resolve(JSON.parse(fakeOpen(id, field, sealed)) as unknown),
    sealPush: (n: { title: string; body: string }) => Promise.resolve({ v: 1 as const, space: id, e: 1, iv: 'AAAAAAAAAAAAAAAA', ct: b64(`${n.title}|${n.body}`) }),
    openPush: (p: { space: string; ct: string }) => {
      if (p.space !== id) return Promise.reject(new Error('another space'));
      const [title, body] = unb64(p.ct).split('|');
      return Promise.resolve({ title: title ?? '', body: body ?? '', url: `/chat?c=${id.slice(5)}` });
    },
    fileKey: () => Promise.resolve({} as CryptoKey),
    openLegacy: () => Promise.reject(new Error('no legacy key')),
  };
}
const keysRequest = vi.fn((_method: string, _path: string, _body?: unknown): Promise<unknown> => Promise.resolve({ ok: true }));
const fakeLib = {
  e2ee: { state: signal('on'), deviceId: signal<string | null>('dev-ana') },
  space: (id: string) => fakeSpace(id),
  setLegacyKeySource: vi.fn(),
  signMessage: () => ({ dev: 'D'.repeat(22), sig: 'S'.repeat(86) }),
  checkMessageSig: vi.fn(() => Promise.resolve('ok')),
  search: { put: vi.fn(() => Promise.resolve()), remove: vi.fn(() => Promise.resolve()), removeSpace: vi.fn(() => Promise.resolve()) },
  keysRequest,
  openSafe: async (handle: { open: (field: string, v: string) => Promise<string> }, field: string, v: string) => {
    try {
      return await handle.open(field, v);
    } catch {
      return '🔒';
    }
  },
  // "Encrypting" a file: the bytes with a marker in front.
  encryptFile: (src: Blob) => ({ size: src.size + 4, slice: async () => new Uint8Array([69, 50, 69, 33, ...new Uint8Array(await src.arrayBuffer())]) }),
};
vi.mock('@lib/e2ee', () => fakeLib);

const socket = { open: false, sent: [] as Record<string, unknown>[] };
vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    isOpen: () => socket.open,
    send: (frame: Record<string, unknown>) => socket.open && socket.sent.push(frame) > 0,
    subscribe: () => () => undefined,
    whenOpen: () => Promise.resolve(socket.open),
    wake: () => undefined,
  }),
}));
vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => true,
  initE2E: vi.fn(() => Promise.resolve({})),
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && (value as { v?: unknown }).v === 1,
  hasConversationKey: vi.fn(() => true),
  ensureConversationKey: vi.fn(() => Promise.resolve(null)),
  rawConversationKey: vi.fn(() => Promise.resolve(new Uint8Array(32))),
  requestKeyShare: vi.fn(),
  encryptText: vi.fn((_conv: string, text: string) => Promise.resolve({ v: 1, iv: 'iv', ct: `sealed:${text}` })),
  decryptText: vi.fn((_conv: string, envelope: { ct: string }) => Promise.resolve(envelope.ct.replace('sealed:', ''))),
  blockKeyExport: vi.fn(),
  mentionsIn: vi.fn(() => []),
}));
vi.mock('../data/api', () => ({
  chatApi: {
    sendText: vi.fn(),
    messages: vi.fn(),
    read: vi.fn(() => Promise.resolve({})),
    conversations: vi.fn(),
    rename: vi.fn((cid: string, title: string) => Promise.resolve({ conversation: { id: cid, title } })),
    setAvatar: vi.fn(),
    startDirect: vi.fn(),
  },
  uploadAttachments: vi.fn(),
  fileUrl: (cid: string, mid: string, i: number) => `/f/${cid}/${mid}/${i}`,
}));

const { chatApi } = await import('../data/api');
const { ChatBadge, ChatLocked } = await import('./parts');
const state = await import('./state');
const { loadLib } = await import('./lib');
const { sendText } = await import('../data/send');
const { decryptMessages, setDecryptUser, texts } = await import('../data/decrypt');
const store = await import('../data/store');

function ready(id: string, status: Partial<FakeStatus>): void {
  fakeSpace(`chat:${id}`);
  spaces.get(`chat:${id}`)!.status.value = { e2e: false, ready: false, waiting: [], epoch: 0, ...status };
}

beforeEach(async () => {
  who.me = person({ e2ee: true });
  fakeLib.e2ee.state.value = 'on';
  spaces.clear();
  keysRequest.mockClear();
  socket.sent = [];
  await loadLib();
  store.setMe('ana');
  setDecryptUser('ana');
});

afterEach(() => {
  cleanup();
  state.forgetOpened();
  vi.mocked(chatApi.sendText).mockReset();
});

describe('the badge and the locked notice', () => {
  const group: Conversation = conv('g1', { kind: 'group', title: 'Team', members: [member('ana'), member('cleo')] });

  it('show nothing new with the flag off', () => {
    who.me = person({});
    render(
      <>
        <ChatBadge c={{ ...group, e2ee: 'e2e' }} />
        <ChatLocked c={{ ...group, e2ee: 'e2e' }} />
      </>,
    );
    expect(document.querySelector('.e2ee-badge')).toBeNull();
    expect(document.querySelector('.chat-e2ee-locked')).toBeNull();
  });

  it('says end to end, or who it is waiting for', async () => {
    const { rerender } = render(<ChatBadge c={{ ...group, e2ee: 'e2e' }} />);
    expect(await screen.findByText(describeStatus({ e2e: true, ready: true, waiting: [], epoch: 1 }, false).label)).toBeTruthy();
    state.noteStatus('g1', { e2e: false, ready: false, waiting: ['cleo'], epoch: 0 });
    rerender(<ChatBadge c={group} />);
    const waiting = describeStatus({ e2e: false, ready: false, waiting: ['cleo'], epoch: 0 }, false, () => 'Cleo').label;
    expect(waiting).toContain('Cleo');
    expect(await screen.findByText(waiting)).toBeTruthy();
  });

  it('shows the locked notice only for an end-to-end chat this device has no keys for', () => {
    fakeLib.e2ee.state.value = 'locked';
    render(<ChatLocked c={{ ...group, e2ee: 'e2e' }} />);
    expect(document.querySelector('.chat-e2ee-locked')).not.toBeNull();
    cleanup();
    render(<ChatLocked c={group} />);
    expect(document.querySelector('.chat-e2ee-locked')).toBeNull();
    cleanup();
    fakeLib.e2ee.state.value = 'on';
    state.noteStatus('g1', { e2e: true, ready: true, waiting: [], epoch: 1, error: 'no_key' });
    render(<ChatLocked c={group} />);
    expect(document.querySelector('.chat-e2ee-locked')).not.toBeNull();
  });
});

describe('sending', () => {
  it('goes as version 2 with mentions and a sealed push in an end-to-end chat', async () => {
    store.conversations.value = [conv('e1', { e2ee: 'e2e' })];
    ready('e1', { e2e: true, ready: true, epoch: 1 });
    vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages: [], pins: [], receipts: [] });
    await store.openThread('e1');
    vi.mocked(chatApi.sendText).mockResolvedValueOnce({ message: msg('m1', 'e1', 'ana') });
    await sendText('e1', { body: 'Hi @ben' });
    // The old key is epoch 0's source before any epoch 1 is made.
    expect(fakeLib.setLegacyKeySource).toHaveBeenCalledWith('chat', expect.any(Function));
    const body = vi.mocked(chatApi.sendText).mock.calls[0]![1] as unknown as { e2e: Record<string, unknown>; mentions: string[]; push: Record<string, unknown> };
    expect(body.e2e).toMatchObject({ v: 2, e: 1, iv: 'AAAAAAAAAAAAAAAA', dev: 'D'.repeat(22), sig: 'S'.repeat(86) });
    expect(body.mentions).toEqual(['ben']);
    expect(body.push).toMatchObject({ v: 1, space: 'chat:e1' });
    const opened = JSON.parse(fakeOpen('chat:e1', 'msg', `e2e1.1.${String(body.e2e['iv'])}.${String(body.e2e['ct'])}`)) as Record<string, unknown>;
    expect(opened).toEqual({ text: 'Hi @ben', mentions: ['ben'] });
  });

  it('a ready chat becomes end to end on its first send', async () => {
    store.conversations.value = [conv('r1')];
    ready('r1', { ready: true });
    vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages: [], pins: [], receipts: [] });
    await store.openThread('r1');
    vi.mocked(chatApi.sendText).mockResolvedValueOnce({ message: msg('m2', 'r1', 'ana') });
    await sendText('r1', { body: 'first' });
    expect(spaces.get('chat:r1')!.ensured).toBe(1);
    expect((vi.mocked(chatApi.sendText).mock.calls[0]![1] as unknown as { e2e: { v: number } }).e2e.v).toBe(2);
  });

  it('stays the old way in a plain chat, and with the flag off', async () => {
    store.conversations.value = [conv('p1')];
    ready('p1', { waiting: ['ben'] });
    vi.mocked(chatApi.messages).mockResolvedValue({ messages: [], pins: [], receipts: [] });
    await store.openThread('p1');
    vi.mocked(chatApi.sendText).mockResolvedValue({ message: msg('m3', 'p1', 'ana') });
    await sendText('p1', { body: 'hello' });
    who.me = person({});
    store.conversations.value = [conv('p2', { e2ee: 'e2e' })];
    await store.openThread('p2');
    await sendText('p2', { body: 'hello' });
    const calls = vi.mocked(chatApi.sendText).mock.calls.map((call) => call[1] as unknown as { e2e: unknown; push?: unknown });
    expect(calls.map((c) => c.e2e)).toEqual([
      { v: 1, iv: 'iv', ct: 'sealed:hello' },
      { v: 1, iv: 'iv', ct: 'sealed:hello' },
    ]);
    expect(calls.every((c) => c.push === undefined)).toBe(true);
  });
});

describe('reading', () => {
  it('opens version 2 messages on the decrypt path, and says when the sender is not confirmed', async () => {
    const sealedMeta = (text: string) => {
      const [, e, iv, ct] = fakeSeal('chat:e2', 'msg', JSON.stringify({ text, mentions: [] })).split('.');
      return { v: 2, e: Number(e), iv, ct, dev: 'D'.repeat(22), sig: 'S'.repeat(86) };
    };
    const one = msg('m10', 'e2', 'ben', { body: '', e2e: true, metadata: { e2e: sealedMeta('secret words') } });
    const two = msg('m11', 'e2', 'ben', { body: '', e2e: true, metadata: { e2e: sealedMeta('second') } });
    fakeLib.checkMessageSig.mockResolvedValueOnce('ok').mockResolvedValueOnce('bad');
    await decryptMessages({ id: 'e2', members: [member('ana'), member('ben')] }, [one, two]);
    expect(texts.value.get('m10')).toMatchObject({ body: 'secret words', state: 'ok' });
    expect(texts.value.get('m11')).toMatchObject({ body: 'second', state: 'ok' });
    expect(state.opened.value.get('m10')?.verified).toBe(true);
    expect(state.opened.value.get('m11')?.verified).toBe(false);
  });
});

describe('the migration', () => {
  function ctx(saved: Record<string, unknown> | null) {
    const notes: { done: number; total: number | null; note?: Readonly<Record<string, unknown>> }[] = [];
    const control = new AbortController();
    const context: MigrateContext = {
      signal: control.signal,
      saved,
      progress: (done, total, note) => {
        notes.push({ done, total, ...(note ? { note } : {}) });
        return Promise.resolve();
      },
    };
    return { context, notes, control };
  }
  const ids = Array.from({ length: 120 }, (_x, i) => `c${String(i).padStart(3, '0')}`);

  beforeEach(async () => {
    (await import('./tidied')).forgetTidied();
    vi.mocked(chatApi.conversations).mockResolvedValue({ conversations: [...ids].reverse().map((id) => conv(id, id === 'c001' ? { kind: 'group', title: 'Old name' } : {})) });
    // Every third chat is end to end already, the next one is ready, the one after waits for Ben.
    const kinds: Partial<FakeStatus>[] = [{ e2e: true, ready: true, epoch: 1 }, { ready: true }, { waiting: ['ben'] }];
    for (const [i, id] of ids.entries()) ready(id, kinds[i % 3]!);
  });

  it('moves ready chats in batches of 50, seals plain names, cleans up, then drops the old private key', async () => {
    const migrate = (await import('./migrate')).default;
    const run = ctx(null);
    await migrate(run.context);
    expect(run.notes.map((n) => n.done)).toEqual([50, 100, 120, 120]);
    expect(run.notes[0]!.note).toMatchObject({ after: 'c049' });
    expect(run.notes.at(-1)!.note).toMatchObject({ identity: true });
    const cleaned = keysRequest.mock.calls.filter((call) => call[1].endsWith('/cleanup')).map((call) => call[1].split('/')[5]);
    // Already end to end, and made end to end now; not those still waiting.
    expect(cleaned).toHaveLength(80);
    expect(cleaned).toContain('c000');
    expect(cleaned).toContain('c001');
    expect(cleaned).not.toContain('c002');
    expect(spaces.get('chat:c001')!.ensured).toBe(1);
    expect(keysRequest.mock.calls.filter((call) => call[1] === '/api/chat/e2ee/identity')).toHaveLength(1);
    const renamed = vi.mocked(chatApi.rename).mock.calls.find((call) => call[0] === 'c001');
    expect(fakeOpen('chat:c001', 'title', renamed![1])).toBe('Old name');
  });

  it('resumes after the last batch done, and running again does no harm', async () => {
    const migrate = (await import('./migrate')).default;
    const run = ctx({ after: 'c099' });
    await migrate(run.context);
    const cleaned = keysRequest.mock.calls.filter((call) => call[1].endsWith('/cleanup')).map((call) => call[1].split('/')[5]!);
    expect(cleaned.every((id) => id > 'c099')).toBe(true);
    expect(run.notes.map((n) => n.done)).toEqual([120, 120]);
    keysRequest.mockClear();
    const again = ctx({ after: 'c119', identity: true });
    await migrate(again.context);
    expect(keysRequest).not.toHaveBeenCalled();
    // Stopped part way: nothing after the stop.
    keysRequest.mockClear();
    const stopped = ctx(null);
    stopped.control.abort();
    await migrate(stopped.context);
    expect(stopped.notes).toEqual([]);
  });
});

describe('the search catch-up', () => {
  it('walks older pages into search, waits while the tab is hidden, and resumes where it stopped', async () => {
    const search = await import('./search');
    search.forgetWalked();
    const all = Array.from({ length: 120 }, (_x, i) => msg(`w${String(i).padStart(3, '0')}`, 'w1', 'ben'));
    const page = vi.fn((_id: string, before: string | null) => {
      const end = before ? all.findIndex((m) => m.id === before) : all.length;
      return Promise.resolve(all.slice(Math.max(0, end - 50), end));
    });
    const seen: string[] = [];
    let hiddenChecks = 2;
    const control = new AbortController();
    const deps = {
      page,
      open: (_id: string, list: readonly { id: string }[]) => {
        seen.push(...list.map((m) => m.id));
        if (seen.length === 50) control.abort();
        return Promise.resolve();
      },
      hidden: () => hiddenChecks-- > 0,
      sleep: () => Promise.resolve(),
    };
    await search.walkHistory(['w1'], deps, control.signal);
    expect(seen).toHaveLength(50);
    expect(page).toHaveBeenCalledTimes(1);
    await search.walkHistory(['w1'], deps, new AbortController().signal);
    expect(new Set(seen).size).toBe(120);
    expect(page.mock.calls.at(-1)![1]).toBe('w020');
    // Done: a later run asks for nothing.
    page.mockClear();
    await search.walkHistory(['w1'], deps, new AbortController().signal);
    expect(page).not.toHaveBeenCalled();
  });
});

describe('toasts', () => {
  it('open the sealed push beside the general words, and keep the general words when it cannot be opened', async () => {
    const notify = await import('./notify');
    const push = await fakeSpace('chat:e1').sealPush({ title: 'Ben', body: 'See you at 6' });
    // A chat message's frame: `e2e` is the message itself, `push` the sealed push.
    const frame = { type: 'chat_notify', conversation_id: 'e1', sender: 'ben', preview: 'New message from Ben', e2e: { v: 2, e: 1 }, push };
    expect(state.sealedPushOf(frame)).toEqual(push);
    expect(state.sealedPushOf({ e2e: { v: 1, iv: 'x', ct: 'y' } })).toBeNull();
    expect(await notify.openToast(push)).toEqual({ title: 'Ben', body: 'See you at 6', url: '/chat?c=e1' });
    expect(await notify.openToast({ ...push, ct: '!!!' })).toBeNull();
    fakeLib.e2ee.state.value = 'locked';
    expect(await notify.openToast(push)).toBeNull();
  });

  it("open a collab item's sealed title, or say what it is", async () => {
    const notify = await import('./notify');
    const title = fakeSeal('poll:p1', 'question', 'Lunch where?');
    const frame = { kind: 'collab', collab_kind: 'poll', collab_id: 'p1', title, sender: 'ben', preview: `Voted · ${title}` };
    expect(await notify.openCollabToast(frame, 'A poll')).toEqual({ sender: 'ben', preview: 'Voted · Lunch where?' });
    const elsewhere = { ...frame, title: fakeSeal('poll:p2', 'question', 'x'), preview: 'Voted' };
    expect(await notify.openCollabToast(elsewhere, 'A poll')).toEqual({ sender: 'ben', preview: 'Voted' });
    expect(await notify.openCollabToast({ ...frame, title: 'Plain' }, 'A poll')).toBeNull();
  });
});

describe('cards', () => {
  it("show a title sealed in the item's own space once it opens, and the kind's words until then", async () => {
    const { cardTitle } = await import('./parts');
    const m = msg('k1', 'e1', 'ben');
    const sealed = fakeSeal('meet:M1', 'title', 'Team sync');
    expect(cardTitle(m, { kind: 'meet', id: 'M1', title: sealed })).toBe('Meeting');
    await vi.waitFor(() => expect(cardTitle(m, { kind: 'meet', id: 'M1', title: sealed })).toBe('Team sync'));
    // Sealed for another item: never shown as this one.
    const moved = fakeSeal('meet:M1', 'title', 'Other');
    expect(cardTitle(m, { kind: 'meet', id: 'M2', title: moved })).toBe('Meeting');
    await new Promise((done) => setTimeout(done, 20));
    expect(cardTitle(m, { kind: 'meet', id: 'M2', title: moved })).toBe('Meeting');
    expect(cardTitle(m, { kind: 'list', id: 'L1', title: '' })).toBe('A list');
    // A card posted without its title takes the one the chat's refs hold for the item.
    const refs = await import('../data/refs');
    refs.setRefs(m.conversation_id, [{ kind: 'list', id: 'L9', title: fakeSeal('list:L9', 'title', 'Groceries') }, { kind: 'poll', id: 'P9', title: 'Plain question?' }]);
    await vi.waitFor(() => expect(cardTitle(m, { kind: 'list', id: 'L9', title: '' })).toBe('Groceries'));
    expect(cardTitle(m, { kind: 'poll', id: 'P9', title: '' })).toBe('Plain question?');
    expect(cardTitle(m, { kind: 'list', id: 'L8', title: '' })).toBe('A list');
    refs.setRefs(m.conversation_id, []);
    expect(cardTitle(m, { kind: 'poll', id: 'P1', title: 'Lunch?' })).toBe('Lunch?');
    // The sealed message's words come first.
    state.noteOpened('k2', { payload: { text: '', mentions: [], card: { kind: 'poll', id: 'P1', title: 'Where?' } }, verified: true, stamp: '' });
    expect(cardTitle(msg('k2', 'e1', 'ben'), { kind: 'poll', id: 'P1', title: '' })).toBe('Where?');
    // Flag off: as before.
    who.me = person({});
    expect(cardTitle(m, { kind: 'list', id: 'L1', title: '' })).toBe('list');
  });
});

describe('the incoming-call popup', () => {
  it('shows the lock for an end-to-end chat only', async () => {
    const runtime = await import('../always/runtime');
    const { IncomingCall } = await import('../always/IncomingCall');
    store.conversations.value = [conv('e1', { e2ee: 'e2e' }), conv('p1')];
    runtime.fallbackRing.value = { conversation_id: 'e1', call_id: 'x1', from: 'ben', mode: 'audio' };
    render(<IncomingCall />);
    expect(document.querySelector('.chat-ring-e2ee')).not.toBeNull();
    cleanup();
    runtime.fallbackRing.value = { conversation_id: 'p1', call_id: 'x2', from: 'ben', mode: 'audio' };
    render(<IncomingCall />);
    expect(document.querySelector('.chat-ring-e2ee')).toBeNull();
    runtime.fallbackRing.value = null;
  });
});

describe("Blinks' replies", () => {
  it('go to the direct chat sealed when it is end to end', async () => {
    const { chatActions } = await import('../actions');
    const reply = chatActions().find((action) => action.id === 'chat.blink-reply')!;
    vi.mocked(chatApi.startDirect).mockResolvedValueOnce({ conversation: conv('d1', { e2ee: 'e2e', members: [member('ana'), member('ben')] }) });
    ready('d1', { e2e: true, ready: true, epoch: 1 });
    vi.mocked(chatApi.sendText).mockResolvedValueOnce({ message: msg('m9', 'd1', 'ana') });
    const ctx: Parameters<typeof reply.run>[0] = { selection: [{ kind: 'person', id: 'ben', title: 'Nice view', url: '/blinks?reply=b1' }], section: 'blinks', route: '/blinks' };
    await reply.run(ctx);
    const body = vi.mocked(chatApi.sendText).mock.calls[0]![1] as unknown as { e2e: Record<string, unknown>; push: unknown };
    expect(body.e2e).toMatchObject({ v: 2, e: 1 });
    expect(JSON.stringify(body)).not.toContain('Nice view');
    expect(JSON.parse(fakeOpen('chat:d1', 'msg', `e2e1.1.${String(body.e2e['iv'])}.${String(body.e2e['ct'])}`))).toMatchObject({ text: 'Nice view' });
  });
});

describe('read-only copies', () => {
  it("seal the snapshot to the chat's key, keep only sizes and times plain, and encrypt copied attachments", async () => {
    const { sealShare, shareField } = await import('./share');
    const snapshot = { subject: 'Plan', attachments: [{ name: 'a.txt', size: 5, type: 'text/plain' }] };
    const made = await sealShare('e1', { kind: 'mail', name: 'abc' }, snapshot, [{ index: 0, data: btoa('hello') }, { bad: true }]);
    expect(made.snapshot['files']).toEqual([{ size: 5 }]);
    expect(JSON.stringify(made.snapshot)).not.toContain('Plan');
    expect(JSON.parse(fakeOpen('chat:e1', shareField('mail', 'abc'), String(made.snapshot['e2e'])))).toEqual(snapshot);
    expect(made.files).toHaveLength(1);
    expect(atob(made.files![0]!.data)).toBe('E2E!hello');
    const event = await sealShare('e1', { kind: 'event', name: 'ev1' }, { title: 'Dentist', start: '2026-12-21T09:00:00Z', end: '2026-12-21T10:00:00Z' });
    expect(Object.keys(event.snapshot).sort((a, b) => a.localeCompare(b))).toEqual(['e2e', 'start']);
    expect(event.files).toBeUndefined();
  });
});

