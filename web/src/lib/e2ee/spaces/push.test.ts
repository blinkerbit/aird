// Notifications on the page and in the service worker: openPush with the
// worker's checks, a decrypt-only push key kept for every epoch this device
// opens (from a wrap, through prevCt, after an older build kept one without
// it), and chat's legacy source reaching handles made before it was set,
// the grants worker's among them.
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, openBrowser, personOn, type Browser } from '../testing/browsers';
import { aeadSeal, importAesKey } from '../crypto/aead';
import { b64u, fromB64u, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { L } from '../crypto/label';
import type { SealedPush } from '../types';
import { checkedPushEpoch, openPushChecked } from './push';
import { openPushText } from './sealed';

let opened: Browser[] = [];
async function people(server: FakeKeysServer, ...users: string[]): Promise<Browser[]> {
  const out: Browser[] = [];
  for (const user of users) out.push(await personOn(server, user));
  opened.push(...out);
  return out;
}

afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

const decryptOnly = (key: CryptoKey | undefined) => key !== undefined && !key.extractable && key.usages.join() === 'decrypt';

describe('openPush', () => {
  it('opens what another member sealed, keeping a decrypt-only push key', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('list:abc', ['asha', 'ben']);
    const sealed = await asha!.run(() => asha!.lib.space('list:abc').sealPush({ title: 'Due', body: 'Milk', url: '/lists/abc' }));
    const bens = ben!.lib.space('list:abc');
    expect(await ben!.run(() => bens.openPush(sealed))).toEqual({ title: 'Due', body: 'Milk', url: '/lists/abc' });
    const kept = await ben!.run(() => ben!.store.getSpaceKey('list:abc', 1));
    expect(decryptOnly(kept?.push)).toBe(true);
    // The service worker's own steps open it with that key.
    expect((await openPushText(kept!.push!, sealed)).body).toBe('Milk');
  });

  it('refuses one sealed for another space, changed, or not shaped like one', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha');
    server.setMembers('self:asha', ['asha']);
    const mine = asha!.lib.space('self:asha');
    const sealed = await asha!.run(() => mine.sealPush({ title: 'T', body: 'B' }));
    await expect(asha!.run(() => asha!.lib.space('self:other').openPush(sealed))).rejects.toThrow('not a sealed push for this space');
    const ct = fromB64u(sealed.ct);
    ct[0]! ^= 1;
    await expect(asha!.run(() => mine.openPush({ ...sealed, ct: b64u(ct) }))).rejects.toThrow();
    await expect(asha!.run(() => mine.openPush({ ...sealed, e: 0 }))).rejects.toThrow('bad epoch');
    await expect(asha!.run(() => mine.openPush({ ...sealed, iv: 'AAAA' }))).rejects.toThrow('bad iv');
    await expect(asha!.run(() => mine.openPush({ ...sealed, v: 2 } as unknown as SealedPush))).rejects.toThrow();
  });

  it('cuts the text and keeps a url only when it is a path on this site, as the worker does', async () => {
    const key = await importAesKey(new Uint8Array(32).fill(4));
    const seal = async (text: unknown): Promise<SealedPush> => {
      const iv = new Uint8Array(12).fill(1);
      const ct = await aeadSeal(key, iv, utf8(canon(text)), L('push|list:x|3'));
      return { v: 1, space: 'list:x', e: 3, iv: b64u(iv), ct: b64u(ct) };
    };
    const seal0 = (bytes: number): SealedPush => ({ v: 1, space: 'list:x', e: 3, iv: b64u(new Uint8Array(12)), ct: b64u(new Uint8Array(bytes)) });
    // Bigger than any sealPush makes: refused before it is opened.
    expect(() => checkedPushEpoch(seal0(4000), 'list:x')).toThrow('bad iv or ct');
    const long = await seal({ title: 't'.repeat(300), body: 'b'.repeat(2100), url: '//evil.example/x' });
    expect(checkedPushEpoch(long, 'list:x')).toBe(3);
    const text = await openPushChecked(key, long);
    expect(text.title).toHaveLength(256);
    expect(text.body).toHaveLength(2048);
    expect(text.title.endsWith('…')).toBe(true);
    expect(text.url).toBeUndefined();
    expect((await openPushChecked(key, await seal({ title: 'a', body: 'b', url: '/\\evil' }))).url).toBeUndefined();
    expect((await openPushChecked(key, await seal({ title: 'a', body: 'b', url: '/chat/1' }))).url).toBe('/chat/1');
    await expect(openPushChecked(key, await seal({ title: 'a' }))).rejects.toThrow('no title or body');
    await expect(openPushChecked(key, await seal(['a']))).rejects.toThrow('no title or body');
  });
});

describe('the push key the service worker reads', () => {
  it('is kept for every epoch opened, the ones reached through prevCt too', async () => {
    const server = new FakeKeysServer();
    const [asha, , cleo] = await people(server, 'asha', 'ben', 'cleo');
    server.setMembers('poll:p1', ['asha', 'ben', 'cleo']);
    const poll = asha!.lib.space('poll:p1');
    const first = await asha!.run(() => poll.sealPush({ title: 'One', body: 'epoch 1' }));
    server.setMembers('poll:p1', ['asha', 'cleo']);
    poll.stale();
    const second = await asha!.run(() => poll.sealPush({ title: 'Two', body: 'epoch 2' }));
    expect([first.e, second.e]).toEqual([1, 2]);
    // Cleo opens epoch 2 from her wrap; epoch 1 comes through prevCt.
    const hers = cleo!.lib.space('poll:p1');
    expect((await cleo!.run(() => hers.openPush(second))).title).toBe('Two');
    expect((await cleo!.run(() => hers.openPush(first))).title).toBe('One');
    for (const e of [1, 2]) {
      const kept = await cleo!.run(() => cleo!.store.getSpaceKey('poll:p1', e));
      expect(decryptOnly(kept?.push)).toBe(true);
    }
    expect((await openPushText((await cleo!.run(() => cleo!.store.getSpaceKey('poll:p1', 1)))!.push!, first)).body).toBe('epoch 1');
  });

  it('is put back when an older build kept the epoch without it', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha');
    server.setMembers('self:asha', ['asha']);
    const sealedField = await asha!.run(() => asha!.lib.space('self:asha').seal('note', 'hello'));
    const entry = (await asha!.run(() => asha!.store.getSpaceKey('self:asha', 1)))!;
    const withoutPush: { push?: CryptoKey } & typeof entry = { ...entry };
    delete withoutPush.push;
    await asha!.run(() => asha!.store.putSpaceKey(withoutPush));
    // The page loads again: a new copy of the library on the same database.
    const again = await openBrowser(server, 'asha', { idb: asha!.idb });
    await again.run((lib) => lib.startE2EE());
    expect(await again.run((lib) => lib.space('self:asha').open('note', sealedField))).toBe('hello');
    expect(decryptOnly((await again.run(() => again.store.getSpaceKey('self:asha', 1)))?.push)).toBe(true);
  });
});

describe('the legacy key source', () => {
  it('reaches a handle made before it was set, through the grants worker', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('chat:c9', ['asha', 'ben']);
    const early = asha!.lib.space('chat:c9');
    await asha!.run(() => asha!.grants.runGrants());
    expect(server.spaces.get('chat:c9')?.state ?? 'plain').toBe('plain');
    const k0 = new Uint8Array(32).fill(7);
    asha!.lib.setLegacyKeySource('chat', (id) => Promise.resolve(id === 'chat:c9' ? k0 : null));
    await asha!.run(() => asha!.grants.runGrants());
    expect(asha!.lib.space('chat:c9')).toBe(early);
    expect(server.spaces.get('chat:c9')!.epochs.map((e) => e.record.epoch).sort((a, b) => a - b)).toEqual([0, 1]);
    const iv = new Uint8Array(12).fill(2);
    const old = await aeadSeal(k0, iv, utf8('before e2e'), utf8('c9'));
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    expect(await ben!.run(() => ben!.lib.space('chat:c9').openLegacy({ iv: b64(iv), ct: b64(old) }))).toBe('before e2e');
    // Epoch 0 is the old key alone: nothing for the service worker there.
    expect((await asha!.run(() => asha!.store.getSpaceKey('chat:c9', 0)))?.push).toBeUndefined();
  });
});
