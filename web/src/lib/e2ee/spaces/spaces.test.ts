// Spaces end to end: epoch 1 when ready, sealing and opening between members,
// grants for a newcomer, rotation after a removal (prevCt chain), legacy
// epoch 0, push text the service worker can open, call and file keys, and the
// refusals: a wrong field, a forged epoch, a broken commit, a key change.
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, personOn, type Browser } from '../testing/browsers';
import { b64u, equalBytes, fromB64u } from '../crypto/bytes';
import { aeadSeal } from '../crypto/aead';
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

describe('a shared space', () => {
  it('waits for everyone, then makes epoch 1 and seals between members', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('list:abc', ['asha', 'ben', 'cleo']);
    const list = asha!.lib.space('list:abc');
    expect(await asha!.run(() => list.ensure())).toBe(false);
    expect(list.status.value).toMatchObject({ e2e: false, ready: false, waiting: ['cleo'] });
    await expect(asha!.run(() => list.seal('title', 'x'))).rejects.toMatchObject({ code: 'no_key' });

    server.setMembers('list:abc', ['asha', 'ben']);
    expect(await asha!.run(() => list.ensure())).toBe(true);
    expect(list.status.value).toMatchObject({ e2e: true, epoch: 1 });
    const sealed = await asha!.run(() => list.seal('item:1:text', 'milk'));
    expect(asha!.lib.isSealed(sealed)).toBe(true);
    expect(sealed.startsWith('e2e1.1.')).toBe(true);
    expect(await ben!.run(() => ben!.lib.space('list:abc').open('item:1:text', sealed))).toBe('milk');
    const json = await ben!.run(() => ben!.lib.space('list:abc').sealJSON('labels', { b: 1, a: ['x'] }));
    expect(await asha!.run(() => list.openJSON('labels', json))).toEqual({ a: ['x'], b: 1 });
  });

  it('refuses a value moved to another field, and openSafe shows a lock', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha');
    server.setMembers('self:asha', ['asha']);
    const mine = asha!.lib.space('self:asha');
    const sealed = await asha!.run(() => mine.seal('tag:1:name', 'secret'));
    await expect(asha!.run(() => mine.open('tag:2:name', sealed))).rejects.toThrow();
    expect(await asha!.run(() => asha!.lib.openSafe(mine, 'tag:2:name', sealed))).toBe('🔒');
    expect(await asha!.run(() => asha!.lib.openSafe(mine, 'tag:1:name', sealed))).toBe('secret');
    expect(await asha!.run(() => asha!.lib.openSafe(mine, 'x', 'plain text'))).toBe('plain text');
    expect(await asha!.run(() => asha!.lib.openSafe(mine, 'x', null))).toBe('');
    const parts = sealed.split('.');
    const tampered = [parts[0], parts[1], parts[2], b64u(fromB64u(parts[3]).map((b, i) => (i === 0 ? b ^ 1 : b)))].join('.');
    expect(await asha!.run(() => asha!.lib.openSafe(mine, 'tag:1:name', tampered))).toBe('🔒');
  });

  it('a newcomer gets the key through a grant, and a removal rotates with prevCt', async () => {
    const server = new FakeKeysServer();
    const [asha, ben, cleo] = await people(server, 'asha', 'ben', 'cleo');
    server.setMembers('poll:p1', ['asha', 'ben']);
    const poll = asha!.lib.space('poll:p1');
    await asha!.run(() => poll.ensure());
    const first = await asha!.run(() => poll.seal('question', 'Lunch?'));

    server.setMembers('poll:p1', ['asha', 'ben', 'cleo']);
    await expect(cleo!.run(() => cleo!.lib.space('poll:p1').open('question', first))).rejects.toMatchObject({ code: 'no_key' });
    await asha!.run(() => asha!.grants.runGrants());
    expect(asha!.grants.lastGrantsReport()?.filled).toBe(1);
    expect(await cleo!.run(() => cleo!.lib.space('poll:p1').open('question', first))).toBe('Lunch?');

    server.setMembers('poll:p1', ['asha', 'cleo']);
    poll.stale();
    const second = await asha!.run(() => poll.seal('question', 'Dinner?'));
    expect(second.startsWith('e2e1.2.')).toBe(true);
    const row = server.spaces.get('poll:p1')!;
    expect(row.epochs.find((e) => e.record.epoch === 2)?.record.prevCt).not.toBeNull();
    // Cleo opens both: epoch 2 from her wrap, epoch 1 through prevCt.
    const fresh = cleo!.lib.space('poll:p1');
    fresh.stale();
    expect(await cleo!.run(() => fresh.open('question', second))).toBe('Dinner?');
    expect(await cleo!.run(() => fresh.open('question', first))).toBe('Lunch?');
    // Ben, removed, has no key for epoch 2.
    const bens = ben!.lib.space('poll:p1');
    await expect(ben!.run(() => bens.open('question', second))).rejects.toThrow();
  });

  it('the grants worker makes epoch 1 for a ready space and rotates spaces that need it', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha', 'ben');
    server.setMembers('meet:m1', ['asha', 'ben']);
    await asha!.run(() => asha!.grants.runGrants());
    expect(server.spaces.get('meet:m1')).toMatchObject({ state: 'e2e', epoch: 1 });
    server.spaces.get('meet:m1')!.rotateNeeded = true;
    await asha!.run(() => asha!.grants.runGrants());
    expect(server.spaces.get('meet:m1')).toMatchObject({ epoch: 2, rotateNeeded: false });
    // Chat waits for the legacy hook (builder D).
    server.setMembers('chat:c1', ['asha', 'ben']);
    await asha!.run(() => asha!.grants.runGrants());
    expect(server.spaces.get('chat:c1')?.state ?? 'plain').toBe('plain');
    expect(asha!.grants.lastGrantsReport()?.skipped).toContainEqual({ space: 'chat:c1', why: 'legacy_hook' });
  });
});

describe('what an epoch key gives', () => {
  it('seals push text the service worker can open with the kept push key', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha');
    server.setMembers('self:asha', ['asha']);
    const mine = asha!.lib.space('self:asha');
    const push = await asha!.run(() => mine.sealPush({ title: 'Reminder', body: 'x'.repeat(5000), url: '/lists/1' }));
    expect(JSON.stringify(push).length).toBeLessThan(3072);
    const kept = await asha!.run(() => asha!.store.getSpaceKey('self:asha', push.e));
    expect(kept?.push?.extractable).toBe(false);
    const text = await openPushText(kept!.push!, push);
    expect(text.title).toBe('Reminder');
    expect(text.url).toBe('/lists/1');
    expect(text.body.endsWith('…')).toBe(true);
  });

  it('gives every member the same call key and file key', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('meet:m2', ['asha', 'ben']);
    const a = asha!.lib.space('meet:m2');
    await asha!.run(() => a.ensure());
    const b = ben!.lib.space('meet:m2');
    const ka = await asha!.run(() => a.callKey('room-1'));
    const kb = await ben!.run(() => b.callKey('room-1', 1));
    expect(equalBytes(ka, kb)).toBe(true);
    expect(equalBytes(ka, await asha!.run(() => a.callKey('room-2')))).toBe(false);
    const file = asha!.lib.encryptFile(new Blob(['hello file']), await asha!.run(() => a.fileKey()));
    const cipher = new Blob([(await file.slice(0, file.size)) as Uint8Array<ArrayBuffer>]);
    const plain = await ben!.run(async () => ben!.lib.decryptBlob(cipher, await b.fileKey(1), 'text/plain'));
    expect(await plain.text()).toBe('hello file');
  });

  it('opens legacy epoch 0 through epoch 1 (format §6.4)', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('chat:conv1', ['asha', 'ben']);
    const k0 = new Uint8Array(32).fill(9);
    const iv = new Uint8Array(12).fill(3);
    const old = await aeadSeal(k0, iv, new TextEncoder().encode('old message'), new TextEncoder().encode('conv1'));
    const btoa64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const chat = asha!.lib.space('chat:conv1', { legacyKey: () => Promise.resolve(k0) });
    await asha!.run(() => chat.ensure());
    expect(server.spaces.get('chat:conv1')!.epochs.map((e) => e.record.epoch).sort((a, b) => a - b)).toEqual([0, 1]);
    const bens = ben!.lib.space('chat:conv1');
    expect(await ben!.run(() => bens.openLegacy({ iv: btoa64(iv), ct: btoa64(old) }))).toBe('old message');
  });
});

describe('refusing bad keys', () => {
  it('refuses an epoch whose signature or commit does not check', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('list:x', ['asha', 'ben']);
    const a = asha!.lib.space('list:x');
    await asha!.run(() => a.ensure());
    const sealed = await asha!.run(() => a.seal('title', 'hi'));
    const envelope = server.spaces.get('list:x')!.epochs[0]!;
    const good = envelope.record;
    (envelope as { record: unknown }).record = { ...good, at: good.at + 1 };
    const b = ben!.lib.space('list:x');
    await expect(ben!.run(() => b.open('title', sealed))).rejects.toMatchObject({ code: 'key_change' });
    expect(b.status.value.error).toBe('key_change');
    (envelope as { record: unknown }).record = { ...good, commit: b64u(new Uint8Array(32)) };
    await expect(ben!.run(() => b.open('title', sealed))).rejects.toMatchObject({ code: 'no_key' });
    (envelope as { record: unknown }).record = good;
    expect(await ben!.run(() => b.open('title', sealed))).toBe('hi');
  });

  it('answers not_member for a space the person is not in', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha');
    server.setMembers('list:theirs', ['ben']);
    const theirs = asha!.lib.space('list:theirs');
    await expect(asha!.run(() => theirs.refresh())).rejects.toMatchObject({ code: 'not_member' });
    expect(theirs.status.value.error).toBe('not_member');
  });

  it('will not wrap for someone whose keys changed until it is accepted', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    server.setMembers('list:k', ['asha', 'ben']);
    const a = asha!.lib.space('list:k');
    await asha!.run(() => a.ensure());
    // Ben starts over (a reset): a new generation 1.
    server.freshSignIn.add('ben');
    await ben!.run((lib) => lib.resetAccount());
    server.spaces.get('list:k')!.rotateNeeded = true;
    a.stale();
    await expect(asha!.run(() => a.seal('title', 'x'))).rejects.toMatchObject({ code: 'key_change' });
    expect(await asha!.run((lib) => lib.keyChanges())).toEqual([expect.objectContaining({ user: 'ben', kind: 'reset' })]);
    const safety = await asha!.run((lib) => lib.safetyNumber('ben'));
    expect(safety.changed).toBe(true);
    await asha!.run((lib) => lib.acceptKeyChange('ben'));
    expect(await asha!.run((lib) => lib.keyChanges())).toEqual([]);
    a.stale();
    const sealed = await asha!.run(() => a.seal('title', 'after'));
    expect(sealed.startsWith('e2e1.2.')).toBe(true);
    const b = ben!.lib.space('list:k');
    b.stale();
    expect(await ben!.run(() => b.open('title', sealed))).toBe('after');
  });

  it('gives both people the same safety number', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    const forAsha = await asha!.run((lib) => lib.safetyNumber('ben'));
    const forBen = await ben!.run((lib) => lib.safetyNumber('asha'));
    expect(forAsha.digits).toBe(forBen.digits);
    expect(forAsha.digits.replaceAll(' ', '')).toMatch(/^\d{60}$/);
    expect(forAsha.qr).toBe(forBen.qr);
    expect(forAsha.changed).toBe(false);
    expect(await asha!.run((lib) => lib.safetyNumber('nobody'))).toEqual({ digits: '', qr: '', changed: false });
  });
});
