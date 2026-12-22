// End-to-end chat with the real lib/e2ee against the fake keys server (two
// browsers): version 2 messages sealed, signed and opened, a forged signature
// caught, old version 1 messages opened through epoch 0 by a member who never
// had the old key, attachments that round-trip (whole and by range), and
// Secure Chat keys signed with the device key. Wave 3: toasts opened from the
// sealed push, and read-only copies sealed to the chat (opened as kit/ref
// openSharedCopy and openSharedFile open them).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeKeysServer } from '@lib/e2ee/testing/fake-server';
import { closeAll, personOn, type Browser } from '@lib/e2ee/testing/browsers';
import type { Message } from '../data/types';
import type * as LibModule from './lib';
import type * as MessagesModule from './messages';
import type * as LegacyModule from './legacy';
import type * as FilesModule from './files';
import type * as SecureModule from './secure';
import type * as StateModule from './state';
import type * as NotifyModule from './notify';
import type * as ShareModule from './share';

// Two browsers' key setup plus real encryption: slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/** The old chat engine: its conversation key for 'c1' (what this browser had before encryption was on). */
const LEGACY_KEY = new Uint8Array(32).map((_x, i) => (i * 7 + 3) & 0xff);
vi.mock('@lib/legacy/chat/e2e', () => ({
  initE2E: () => Promise.resolve(),
  rawConversationKey: (id: string) => Promise.resolve(id === 'c1' ? LEGACY_KEY.slice() : null),
  ensureConversationKey: () => Promise.resolve(false),
  blockKeyExport: () => undefined,
  e2eSupported: () => true,
}));

interface Chat {
  readonly browser: Browser;
  readonly lib: typeof LibModule;
  readonly messages: typeof MessagesModule;
  readonly legacy: typeof LegacyModule;
  readonly files: typeof FilesModule;
  readonly secure: typeof SecureModule;
  readonly state: typeof StateModule;
  readonly notify: typeof NotifyModule;
  readonly share: typeof ShareModule;
}

let opened: Browser[] = [];

/** A person with encryption on, and chat's e2ee modules bound to their browser's lib/e2ee. */
async function chatOn(server: FakeKeysServer, user: string): Promise<Chat> {
  const browser = await personOn(server, user);
  opened.push(browser);
  const lib = await import('./lib');
  await lib.loadLib();
  return {
    browser,
    lib,
    messages: await import('./messages'),
    legacy: await import('./legacy'),
    files: await import('./files'),
    secure: await import('./secure'),
    state: await import('./state'),
    notify: await import('./notify'),
    share: await import('./share'),
  };
}

function message(id: string, meta: unknown, from = 'asha', extra: Partial<Message> = {}): Message {
  return {
    id,
    conversation_id: 'c1',
    sender_username: from,
    sender_id: 1,
    msg_type: 'text',
    body: '',
    metadata: { e2e: meta },
    reply_to_id: null,
    edited_at: null,
    created_at: new Date().toISOString(),
    reactions: [],
    ...extra,
  } as unknown as Message;
}

afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

describe('version 2 messages', () => {
  it('are sealed and signed by one member and opened and confirmed by another', async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    server.setMembers('chat:c1', ['asha', 'ben']);
    const meta = await asha.browser.run(async () => {
      expect(await (await asha.lib.chatSpaceOf('c1')).ensure()).toBe(true);
      return asha.messages.sealMessage('c1', { text: 'Hello <b>Ben</b>', mentions: ['ben'], card: { kind: 'list', id: 'L1', title: 'Groceries' } });
    });
    // What the server checks (aird/plugins/chat/e2ee.py parse_v2).
    expect(meta).toMatchObject({ v: 2, e: 1 });
    expect(meta.iv).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(meta.dev).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(meta.sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(JSON.stringify(meta)).not.toContain('Hello');

    const got = await ben.browser.run(() => ben.messages.openMessage(message('m1', meta)));
    expect(got.verified).toBe(true);
    expect(got.payload).toEqual({ text: 'Hello <b>Ben</b>', mentions: ['ben'], card: { kind: 'list', id: 'L1', title: 'Groceries' } });
    expect(ben.state.opened.value.get('m1')?.payload.text).toBe('Hello <b>Ben</b>');

    // Someone else's name on it, or a signature that doesn't match: opened, but not confirmed.
    const posing = await ben.browser.run(() => ben.messages.openMessage(message('m2', meta, 'ben')));
    expect(posing.verified).toBe(false);
    const forged = { ...meta, sig: `${meta.sig[0] === 'A' ? 'B' : 'A'}${meta.sig.slice(1)}` };
    expect((await ben.browser.run(() => ben.messages.openMessage(message('m3', forged)))).verified).toBe(false);
  });

  it('seal reactions per message and the group name, and the push for the device', async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    server.setMembers('chat:c1', ['asha', 'ben']);
    const { like, title, push } = await asha.browser.run(async () => {
      await (await asha.lib.chatSpaceOf('c1')).ensure();
      return {
        like: await asha.messages.sealReaction('c1', 'm1', '👍'),
        title: await asha.messages.sealTitle('c1', 'Trip planning'),
        push: (await asha.messages.sealPush('c1', { title: 'Asha', body: 'x'.repeat(4000) })) as { v: number; space: string },
      };
    });
    expect(asha.state.isSealedValue(like) && asha.state.isSealedValue(title)).toBe(true);
    expect(push).toMatchObject({ v: 1, space: 'chat:c1' });
    expect(JSON.stringify(push).length).toBeLessThan(3072);
    const reacted = (id: string) => message(id, null, 'asha', { reactions: [{ emoji: like, username: 'asha' }] });
    await ben.browser.run(() => ben.messages.openReactions(reacted('m1')));
    expect(ben.state.reactionText(like)).toBe('👍');
    // A reaction moved to another message doesn't open.
    ben.state.reactions.value = new Map();
    await ben.browser.run(() => ben.messages.openReactions(reacted('m9')));
    expect(ben.state.reactionText(like)).toBe('');
    expect(await ben.browser.run(() => ben.messages.openTitle('c1', title))).toBe('Trip planning');
    expect(ben.state.titleText(title)).toBe('Trip planning');
    // The toast: the sealed push opened on Ben's device (body cut to 600 by the sender).
    const words = await ben.browser.run(() => ben.notify.openToast(push as never));
    expect(words).toEqual({ title: 'Asha', body: `${'x'.repeat(599)}…`, url: '/chat?c=c1' });
    const sealedPush = push as unknown as Record<string, string>;
    const ct = sealedPush['ct']!;
    const changed = { ...sealedPush, ct: `${ct.slice(0, 5)}${ct[5] === 'A' ? 'B' : 'A'}${ct.slice(6)}` };
    expect(await ben.browser.run(() => ben.notify.openToast(changed as never))).toBeNull();
  });
});

describe('old messages sealed later (Wave 4)', () => {
  it("are confirmed by who sealed them, only when they say they are the stored message", async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    server.setMembers('chat:c1', ['asha', 'ben']);
    const at = '2026-11-02T10:00:00.000Z';
    // Ben's device seals Asha's old plain message (seal-history).
    const meta = await ben.browser.run(async () => {
      await (await ben.lib.chatSpaceOf('c1')).ensure();
      return ben.messages.sealMessage('c1', { text: 'Perfect, thank you', mentions: [], before: { id: 'old1', from: 'asha', at } });
    });
    const sealedLater = (id: string, extra: Partial<Message> = {}) =>
      message(id, meta, 'asha', { created_at: at, metadata: { e2e: meta, sealedBy: 'ben', sealedAt: new Date().toISOString() }, ...extra });
    const got = await asha.browser.run(() => asha.messages.openMessage(sealedLater('old1')));
    expect(got.verified).toBe(true);
    expect(got.sealedBy).toBe('ben');
    expect(got.payload.text).toBe('Perfect, thank you');
    // Moved onto another message, or another sender or time: not confirmed.
    expect((await asha.browser.run(() => asha.messages.openMessage(sealedLater('old2')))).verified).toBe(false);
    expect((await asha.browser.run(() => asha.messages.openMessage(sealedLater('old1', { sender_username: 'ben' })))).verified).toBe(false);
    expect((await asha.browser.run(() => asha.messages.openMessage(sealedLater('old1', { created_at: new Date().toISOString() })))).verified).toBe(false);
    // Without the server's sealedBy it is checked as Asha's own, and Ben's signature isn't hers.
    const plain = message('old1', meta, 'asha', { created_at: at });
    const asIs = await asha.browser.run(() => asha.messages.openMessage(plain));
    expect(asIs.verified).toBe(false);
    expect(asIs.sealedBy).toBeUndefined();
  });
});

describe('an old file message sealed later (staging round 2)', () => {
  it('opens back to the same payload, key order aside, so the check before the swap passes', async () => {
    const { sameJSON } = await import('./seal-history');
    const server = new FakeKeysServer();
    const ana = await chatOn(server, 'ana');
    server.setMembers('chat:c1', ['ana']);
    // A file entry as sealFile makes it (id, name, type, size, key).
    const payload = { text: '', mentions: [], files: [{ id: 'f'.repeat(22), name: 'tamarind.txt', type: 'text/plain', size: 64, key: 'k'.repeat(43) }], before: { id: 'old1', from: 'ana', at: '2026-11-02T10:00:00.000Z' } };
    const back = await ana.browser.run(async () => {
      const space = await ana.lib.chatSpaceOf('c1');
      await space.ensure();
      const meta = await ana.messages.sealMessage('c1', payload);
      return ana.messages.payloadOf(await space.openJSON(ana.messages.MSG_FIELD, `e2e1.${meta.e}.${meta.iv}.${meta.ct}`));
    });
    const want = ana.messages.payloadOf(payload);
    // What the check compared before: the same words, but not the same string.
    expect(JSON.stringify(back)).not.toBe(JSON.stringify(want));
    expect(sameJSON(back, want)).toBe(true);
    expect(sameJSON(back, { ...want, files: [{ ...want.files![0]!, size: 65 }] })).toBe(false);
    expect(sameJSON(back, { ...want, text: 'x' })).toBe(false);
  });
});

describe('read-only copies', () => {
  it("are sealed to the chat's key, and their attachments open with its file key", async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    server.setMembers('chat:c1', ['asha', 'ben']);
    const snapshot = { subject: 'Plan', attachments: [{ name: 'a.txt', size: 5, type: 'text/plain' }] };
    const made = await asha.browser.run(async () => {
      await (await asha.lib.chatSpaceOf('c1')).ensure();
      return asha.share.sealShare('c1', { kind: 'mail', name: 'abc' }, snapshot, [{ index: 0, data: btoa('hello') }]);
    });
    expect(made.snapshot['files']).toEqual([{ size: 5 }]);
    expect(JSON.stringify(made)).not.toContain('Plan');
    const sealed = String(made.snapshot['e2e']);
    const cipher = Uint8Array.from(atob(made.files![0]!.data), (c) => c.charCodeAt(0));
    const { opened, file } = await ben.browser.run(async () => {
      const lib = await ben.lib.loadLib();
      const space = lib.space('chat:c1');
      return {
        opened: await space.openJSON(ben.share.shareField('mail', 'abc'), sealed),
        file: await (await lib.decryptBlob(new Blob([cipher]), await space.fileKey(Number(sealed.split('.')[1])), 'text/plain')).text(),
      };
    });
    expect(opened).toEqual(snapshot);
    expect(file).toBe('hello');
  });
});

describe('old messages through epoch 0', () => {
  it('a member who never had the old key opens them once the chat is end to end', async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    server.setMembers('chat:c1', ['asha', 'ben']);
    // An old message, as the old engine sealed it: AES-GCM under the conversation key, aad = the conversation id.
    const key = await crypto.subtle.importKey('raw', LEGACY_KEY, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('c1') }, key, new TextEncoder().encode('from before')));
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    await asha.browser.run(async () => {
      await asha.legacy.registerLegacySource('asha');
      expect(await (await asha.lib.chatSpaceOf('c1')).ensure()).toBe(true);
    });
    expect(server.spaces.get('chat:c1')).toMatchObject({ state: 'e2e', epoch: 1 });
    const text = await ben.browser.run(() => ben.legacy.openLegacy('c1', { iv: b64(iv), ct: b64(ct) }));
    expect(text).toBe('from before');
  });

  it('epoch 1 waits when the old key cannot be had (it is never made without it)', async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    await chatOn(server, 'ben');
    server.setMembers('chat:c2', ['asha', 'ben']);
    await asha.browser.run(async () => {
      await asha.legacy.registerLegacySource('asha');
      await expect((await asha.lib.chatSpaceOf('c2')).ensure()).rejects.toThrow();
    });
    expect(server.spaces.get('chat:c2')?.state ?? 'plain').toBe('plain');
  });
});

describe('attachments', () => {
  it('round-trip whole and by range, and open with their own key', async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    server.setMembers('chat:c1', ['asha', 'ben']);
    const plain = new Uint8Array(150_000).map((_x, i) => (i * 31 + (i >> 8)) & 0xff);
    const { entry, bytes } = await asha.browser.run(async () => {
      await (await asha.lib.chatSpaceOf('c1')).ensure();
      const sealed = await asha.files.sealFile('c1', new Blob([plain], { type: 'application/pdf' }), { name: 'plan.pdf', type: 'application/pdf' });
      expect(sealed.objects).toHaveLength(1);
      const file = await asha.files.objectFile(sealed.objects[0]!);
      expect(file.name).toBe(`${sealed.entry.id}.e2e`);
      return { entry: sealed.entry, bytes: new Uint8Array(await file.arrayBuffer()) };
    });
    expect(entry).toMatchObject({ name: 'plan.pdf', type: 'application/pdf', size: plain.length });
    expect(new TextDecoder().decode(bytes.slice(0, 8))).toBe('AIRDE2E\u0001');
    const whole = await ben.browser.run(() => ben.files.openObject(bytes, entry.key, entry.type));
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(plain);
    const read = ben.files.decipher(entry.key, entry.size);
    const fetchCipher = (a: number, b: number) => Promise.resolve(bytes.slice(a, b + 1));
    expect(await read(70_000, 140_000, fetchCipher)).toEqual(plain.slice(70_000, 140_001));
    expect(await read(149_990, 149_999, fetchCipher)).toEqual(plain.slice(149_990));
    // A changed byte fails.
    const bad = bytes.slice();
    bad[200] = (bad[200] ?? 0) ^ 1;
    await expect(ben.files.openObject(bad, entry.key, entry.type)).rejects.toThrow();
  });
});

describe('Secure Chat', () => {
  it('signs ephemeral keys with the device key, and the peer checks them against the key log', async () => {
    const server = new FakeKeysServer();
    const asha = await chatOn(server, 'asha');
    const ben = await chatOn(server, 'ben');
    const epk = { x: 'x'.repeat(43), y: 'y'.repeat(43) };
    const sig = await asha.browser.run(() => asha.secure.signEpk('room1', epk, 'ben'));
    expect(sig).toMatch(/^[A-Za-z0-9_-]{108}$/);
    expect(await ben.browser.run(() => ben.secure.verifyEpk('asha', 'room1', epk, sig!))).toBe(true);
    expect(await ben.browser.run(() => ben.secure.verifyEpk('asha', 'room2', epk, sig!))).toBe(false);
    // Someone with encryption on is never believed on the old signature.
    expect(await ben.browser.run(() => ben.secure.verifyEpk('asha', 'room1', epk, 'old-p256-signature-abcdefghijklmnop'))).toBe(false);
    // Someone without it: checked the old way (null), and signed the old way for them.
    expect(await ben.browser.run(() => ben.secure.verifyEpk('cleo', 'room1', epk, 'old-p256-signature-abcdefghijklmnop'))).toBeNull();
    expect(await asha.browser.run(() => asha.secure.signEpk('room1', epk, 'cleo'))).toBeNull();
  });
});
