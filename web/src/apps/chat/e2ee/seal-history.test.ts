// Old readable messages sealed in the background (./seal-history): the
// person's own first, in small batches, resumed where the last page load
// stopped; files swapped for encrypted objects that were checked to open back
// to the same bytes; nothing sent that didn't open back to what was sealed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decipher } from '@lib/e2ee/files/decrypt';
import { encryptFile } from '@lib/e2ee/files/encrypt';
import type { Message } from '../data/types';
import type { SealedUpload } from './files';
import { BATCH, forgetSealed, MAX_RUN_BYTES, RETRY_MS, sameBytes, sealableHere, sealedProgress, sealHistory, type PlainMessage, type PlainPage, type SealDeps, type SealItem } from './seal-history';
import type { MessagePayload, V2Meta } from './state';

const CID = 'c1';
const META: V2Meta = { v: 2, e: 1, iv: 'i'.repeat(16), ct: 'c'.repeat(30), dev: 'd'.repeat(22), sig: 's'.repeat(86) };

function msg(id: string, from: string, extra: Partial<PlainMessage> = {}): PlainMessage {
  const base: Message = {
    id,
    conversation_id: CID,
    sender_username: from,
    msg_type: 'text',
    body: `words of ${id}`,
    metadata: {},
    reply_to_id: null,
    edited_at: null,
    created_at: `2026-12-0${id.length}T10:00:00Z`,
    reactions: [],
    e2e: false,
  };
  return { ...base, readable: ['body'], ...extra };
}

/** A server: pages of readable messages, mine or not, `size` a page; what was swapped. */
function server(all: PlainMessage[], size = 3) {
  const sealed = new Set<string>();
  const sent: SealItem[][] = [];
  const pages: string[] = [];
  const list = (_cid: string, { before, mine }: { before: string | null; mine: boolean }): Promise<PlainPage> => {
    pages.push(`${mine ? 'mine' : 'all'}:${before ?? ''}`);
    const pool = all.filter((m) => (m.sender_username === 'ana') === mine);
    const start = before ? pool.findIndex((m) => m.id === before) + 1 : 0;
    const slice = pool.slice(start, start + size).filter((m) => !sealed.has(m.id));
    const scanned = pool.slice(start, start + size);
    const next = start + size < pool.length ? (scanned.at(-1)?.id ?? null) : null;
    return Promise.resolve({ messages: slice, next });
  };
  const send = (_cid: string, items: readonly SealItem[]) => {
    sent.push([...items]);
    for (const item of items) sealed.add(item.id);
    return Promise.resolve({ sealed: items.map((i) => i.id), refused: {} });
  };
  return { list, send, sent, pages, sealed };
}

function deps(over: Partial<SealDeps> & Pick<SealDeps, 'list' | 'send'>): SealDeps & { sealedPayloads: MessagePayload[] } {
  const sealedPayloads: MessagePayload[] = [];
  return {
    me: 'ana',
    // Ana and Dan are in the chat now; Ben has left.
    members: () => new Set(['ana', 'dan']),
    seal: (_cid, payload) => {
      sealedPayloads.push(payload);
      return Promise.resolve(META);
    },
    verify: () => Promise.resolve(true),
    sealReaction: (_cid, mid, emoji) => Promise.resolve(`e2e1.1.${'r'.repeat(16)}.${mid}${emoji.length}${'x'.repeat(22)}`),
    openV1: () => Promise.resolve('old words'),
    download: () => Promise.resolve(new Blob(['plain file'])),
    sealFile: (_cid, file, meta) =>
      Promise.resolve({
        entry: { id: 'o'.repeat(22), name: meta.name, type: meta.type, size: file.size, key: 'k'.repeat(43) },
        objects: [{ name: `${'o'.repeat(22)}.e2e`, label: meta.name, size: file.size + 112, slice: () => Promise.resolve(new Uint8Array(0)) }],
      }),
    checkFile: () => Promise.resolve(true),
    upload: (cid, objects) => Promise.resolve(objects.map((o) => `.aird-chats/c/${cid}/k1/${o.name}`)),
    hidden: () => false,
    sleep: () => Promise.resolve(),
    ...over,
    sealedPayloads,
  };
}

const signal = () => new AbortController().signal;

beforeEach(() => {
  forgetSealed();
});

describe('sealing old messages', () => {
  it("seals only the person's own messages and those of people no longer in the chat, never a current member's", async () => {
    const all = [msg('m1', 'ana'), msg('d1', 'dan'), msg('b1', 'ben'), msg('d2', 'dan', { readable: ['reactions'], reactions: [{ username: 'ana', emoji: '👍' }] })];
    // A server out of date (or a page listing everything): Dan's are still never sealed here.
    const s = server(all, 50);
    const d = deps(s);
    const sealedReactions: string[] = [];
    await sealHistory([CID], { ...d, sealReaction: (cid, mid, emoji) => (sealedReactions.push(mid), d.sealReaction(cid, mid, emoji)) }, signal());
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m1', 'b1']);
    expect(d.sealedPayloads.map((p) => p.before?.from)).toEqual(['ana', 'ben']);
    expect(sealedReactions).toEqual([]);
    // Skipped ones aren't "left out": nothing to try again tomorrow.
    expect(sealedProgress(CID)).toMatchObject({ done: true, left: 0 });
    // Members not known here: only the person's own.
    expect(sealableHere({ conversation_id: CID, sender_username: 'ben' }, { me: 'ana', members: () => null })).toBe(false);
    expect(sealableHere({ conversation_id: CID, sender_username: 'ana' }, { me: 'ana', members: () => null })).toBe(true);
  });

  it('counts a not_sender refusal as not its own to retry', async () => {
    const s = server([msg('b1', 'ben')], 50);
    await sealHistory([CID], deps({ ...s, send: (_cid, items) => Promise.resolve({ sealed: [], refused: Object.fromEntries(items.map((i) => [i.id, 'not_sender'])) }) }), signal());
    expect(sealedProgress(CID)).toMatchObject({ done: true, left: 0 });
  });

  it("goes through the person's own messages first, then everyone else's, in batches", async () => {
    const mine = Array.from({ length: 4 }, (_x, i) => msg(`m${i}`, 'ana'));
    const theirs = [msg('t1', 'ben'), msg('t2', 'ben')];
    const s = server([...mine, ...theirs], 50);
    const d = deps(s);
    await sealHistory([CID], d, signal());
    expect(s.pages).toEqual(['mine:', 'all:']);
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m0', 'm1', 'm2', 'm3', 't1', 't2']);
    expect(Math.max(...s.sent.map((b) => b.length))).toBeLessThanOrEqual(BATCH);
    // The payload keeps who sent it and when; the server checks it is this message.
    expect(d.sealedPayloads[0]).toMatchObject({ text: 'words of m0', mentions: [], before: { id: 'm0', from: 'ana', at: mine[0]!.created_at } });
    expect(sealedProgress(CID)).toMatchObject({ done: true, left: 0 });
    // Done: the next page load doesn't ask again.
    s.pages.length = 0;
    await sealHistory([CID], d, signal());
    expect(s.pages).toEqual([]);
  });

  it('splits more than a batch into several swaps', async () => {
    const many = Array.from({ length: BATCH + 3 }, (_x, i) => msg(`m${String(i).padStart(2, '0')}`, 'ana'));
    const s = server(many, 50);
    await sealHistory([CID], deps(s), signal());
    expect(s.sent.map((b) => b.length)).toEqual([BATCH, 3]);
  });

  it('resumes where the last page load stopped', async () => {
    const mine = Array.from({ length: 6 }, (_x, i) => msg(`m${i}`, 'ana'));
    const s = server(mine, 2);
    const control = new AbortController();
    let lists = 0;
    const d = deps({
      ...s,
      list: (cid, q) => {
        lists += 1;
        // The tab closes while the second page is being worked on.
        if (lists === 2) control.abort();
        return s.list(cid, q);
      },
    });
    await sealHistory([CID], d, control.signal);
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m0', 'm1']);
    expect(sealedProgress(CID)).toMatchObject({ pass: 'mine', before: 'm1', done: false });
    s.pages.length = 0;
    await sealHistory([CID], deps(s), signal());
    expect(s.pages[0]).toBe('mine:m1');
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
  });

  it('opens what it sealed before sending: a mismatch is left out and tried again a day later', async () => {
    const s = server([msg('m1', 'ana'), msg('m2', 'ana')], 50);
    let now = 1_000;
    const d = deps({ ...s, verify: (_cid, _meta, payload) => Promise.resolve(payload.before?.id !== 'm2'), now: () => now });
    await sealHistory([CID], d, signal());
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m1']);
    expect(sealedProgress(CID)).toMatchObject({ done: true, left: 1 });
    s.pages.length = 0;
    await sealHistory([CID], deps({ ...s, now: () => now }), signal());
    expect(s.pages).toEqual([]);
    now += RETRY_MS + 1;
    await sealHistory([CID], deps({ ...s, now: () => now }), signal());
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m1', 'm2']);
    expect(sealedProgress(CID)).toMatchObject({ done: true, left: 0 });
  });

  it('swaps a readable file for its checked, uploaded object', async () => {
    const att = { original_name: 'photo.jpg', owner_username: 'ana', owner_rel: `.aird-chats/c/${CID}/photo.jpg`, size_bytes: 10, media_kind: 'image' };
    const gone = { ...att, original_name: 'old.pdf', owner_rel: `.aird-chats/c/${CID}/old.pdf` };
    const m = msg('f1', 'ana', { msg_type: 'file', body: 'our holiday', metadata: { attachments: [att, gone] }, readable: ['body', 'files'] });
    const s = server([m], 50);
    const downloads: number[] = [];
    const d = deps({
      ...s,
      download: (_cid, _mid, index) => {
        downloads.push(index);
        return index === 1 ? Promise.reject(Object.assign(new Error('gone'), { status: 404 })) : Promise.resolve(new Blob(['plain picture'], { type: 'image/jpeg' }));
      },
    });
    await sealHistory([CID], d, signal());
    expect(downloads).toEqual([0, 1]);
    const item = s.sent.flat()[0]!;
    expect(item.objects).toEqual([{ path: `.aird-chats/c/${CID}/k1/${'o'.repeat(22)}.e2e`, of: 0 }]);
    expect(item.missing).toEqual([1]);
    expect(d.sealedPayloads[0]).toMatchObject({ text: 'our holiday', files: [{ name: 'photo.jpg', type: 'image/jpeg' }] });
  });

  it('leaves a file out when its encrypted copy does not open back to the same bytes', async () => {
    const att = { original_name: 'a.bin', owner_username: 'ana', owner_rel: `.aird-chats/c/${CID}/a.bin`, size_bytes: 10 };
    const s = server([msg('f1', 'ana', { msg_type: 'file', metadata: { attachments: [att] }, readable: ['files'] })], 50);
    const upload = vi.fn((cid: string, objects: SealedUpload['objects']) => Promise.resolve(objects.map((o) => `.aird-chats/c/${cid}/k/${o.name}`)));
    await sealHistory([CID], deps({ ...s, checkFile: () => Promise.resolve(false), upload }), signal());
    expect(upload).not.toHaveBeenCalled();
    expect(s.sent).toEqual([]);
  });

  it('stops for this page load once its share of files is used, and goes on next time', async () => {
    const big = (id: string) => msg(id, 'ana', { msg_type: 'file', metadata: { attachments: [{ original_name: `${id}.mov`, owner_rel: `.aird-chats/c/${CID}/${id}.mov`, size_bytes: MAX_RUN_BYTES - 10 }] }, readable: ['files'] });
    const s = server([big('b1'), big('b2')], 50);
    const sized = (blob: number) => deps({ ...s, download: () => Promise.resolve({ size: blob, type: '', slice: () => new Blob() } as unknown as Blob) });
    await sealHistory([CID], sized(MAX_RUN_BYTES - 10), signal());
    expect(s.sent.flat().map((i) => i.id)).toEqual(['b1']);
    expect(sealedProgress(CID)).toBeUndefined();
    await sealHistory([CID], sized(MAX_RUN_BYTES - 10), signal());
    expect(s.sent.flat().map((i) => i.id)).toEqual(['b1', 'b2']);
  });

  it('seals only the reactions of a message whose words are sealed already', async () => {
    const m = msg('r1', 'ben', { body: '', metadata: { e2e: { v: 1, iv: 'x', ct: 'y' } }, reactions: [{ username: 'ana', emoji: '👍' }], readable: ['reactions'] });
    const s = server([m], 50);
    const d = deps(s);
    await sealHistory([CID], d, signal());
    const item = s.sent.flat()[0]!;
    expect(item.e2e).toBeUndefined();
    expect(Object.keys(item.reactions ?? {})).toEqual(['ana']);
    expect(d.sealedPayloads).toEqual([]);
  });

  it('opens an old version 1 message to seal its words', async () => {
    const att = { original_name: 'a.txt', owner_rel: `.aird-chats/c/${CID}/a.txt`, size_bytes: 3 };
    const m = msg('v1', 'ben', { body: '', metadata: { e2e: { v: 1, iv: 'iv', ct: 'ct' }, attachments: [att] }, readable: ['files'] });
    const s = server([m], 50);
    const d = deps({ ...s, openV1: (_cid, envelope) => Promise.resolve(`opened ${envelope.ct}`) });
    await sealHistory([CID], d, signal());
    expect(d.sealedPayloads[0]?.text).toBe('opened ct');
  });

  it('waits while the tab is hidden', async () => {
    const s = server([msg('m1', 'ana')], 50);
    let hidden = 3;
    await sealHistory([CID], deps({ ...s, hidden: () => hidden-- > 0 }), signal());
    expect(hidden).toBeLessThan(0);
    expect(s.sent.flat().map((i) => i.id)).toEqual(['m1']);
  });
});

/** Not random (getRandomValues gives at most 64 KiB at a time); any bytes do. */
function bytesOf(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + 7) & 0xff;
  return out;
}

describe('checking an encrypted file', () => {
  async function sealed(bytes: Uint8Array) {
    const container = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const file = encryptFile(new Blob([bytes as Uint8Array<ArrayBuffer>]), container);
    const upload: SealedUpload = {
      entry: { id: 'o'.repeat(22), name: 'a', type: '', size: bytes.length, key: '' },
      objects: [{ name: 'o.e2e', label: 'a', size: file.size, slice: (a, b) => file.slice(a, b) }],
    };
    return { upload, open: decipher(await file.fileKey, bytes.length) };
  }

  it('says the object opens back to its source, segment by segment', async () => {
    const bytes = bytesOf(200_000);
    const { upload, open } = await sealed(bytes);
    expect(await sameBytes(upload, new Blob([bytes]), open)).toBe(true);
  });

  it('says so when it does not', async () => {
    const bytes = bytesOf(70_000);
    const { upload, open } = await sealed(bytes);
    const other = bytes.slice();
    other[69_999] = other[69_999]! ^ 1;
    expect(await sameBytes(upload, new Blob([other]), open)).toBe(false);
  });
});
