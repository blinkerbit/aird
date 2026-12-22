// Devices leaving and removed: sign-out tells the server (signed, no rotation)
// and still wipes when offline; a device removed from elsewhere wipes all it
// held and says so; chat message signatures check against the sender's
// devices, including removed ones up to when they were removed.
import { afterEach, describe, expect, it } from 'vitest';
import { b64u } from '../crypto/bytes';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, openBrowser, personOn, type Browser } from '../testing/browsers';

let opened: Browser[] = [];
const track = <T extends Browser>(browser: T): T => {
  opened.push(browser);
  return browser;
};

afterEach(async () => {
  await closeAll(opened);
  opened = [];
  sessionStorage.clear();
});

async function twoDevices(server: FakeKeysServer) {
  const first = track(await personOn(server, 'asha'));
  const second = track(await openBrowser(server, 'asha'));
  await second.run(async (lib) => {
    await lib.startE2EE();
    await lib.unlockWithKit(first.words.join(' '));
  });
  return { first, second, secondId: second.lib.e2ee.deviceId.value! };
}

describe('signing out', () => {
  it('removes this device on the server, signed, without a rotation, then wipes', async () => {
    const server = new FakeKeysServer();
    const { second, secondId } = await twoDevices(server);
    await second.run((lib) => lib.signOutClear());
    const call = server.calls.find((c) => c.method === 'DELETE' && c.path === `/api/keys/devices/${secondId}?leaving=1`);
    expect(call?.headers['X-Aird-Device']).toBe(secondId);
    expect(call?.headers['X-Aird-Device-Sig']).toMatch(/^\d+\./);
    expect(server.devicesOf('asha').get(secondId)?.state).toBe('removed');
    expect(server.accounts.get('asha')!.rotateNeeded).toBe(false);
    expect((await second.idb.databases()).map((d) => d.name)).not.toContain('aird-e2ee');
    // Logged with why 'left', which is hashed: the log must still verify everywhere.
    expect(server.log.at(-1)).toMatchObject({ kind: 'device-remove', subject: secondId, why: 'left' });
    // If SSO signs the person straight back in, the key screens say what happened.
    expect(second.lib.e2ee.removed.value).toMatchObject({ user: 'asha', how: 'here' });
  });

  it('still wipes when the server cannot be reached', async () => {
    const server = new FakeKeysServer();
    const { second, secondId } = await twoDevices(server);
    second.lib.configureE2EE({ http: { request: () => Promise.reject(new Error('offline')) } });
    await second.run((lib) => lib.signOutClear());
    expect((await second.idb.databases()).map((d) => d.name)).not.toContain('aird-e2ee');
    expect(server.devicesOf('asha').get(secondId)?.state).toBe('active');
    expect(second.lib.e2ee.removed.value).toBeNull();
  });

  it('with no keys on this browser, sends nothing', async () => {
    const server = new FakeKeysServer();
    const empty = track(await openBrowser(server, 'asha'));
    await empty.run((lib) => lib.signOutClear());
    expect(server.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });
});

describe('removed from another device', () => {
  it('wipes every key it held, in the browser and in memory, and says it was removed', async () => {
    const server = new FakeKeysServer();
    const { first, second, secondId } = await twoDevices(server);
    // Something to forget: a space key and the search index.
    server.setMembers('list:a', ['asha']);
    const sealed = await second.run(async (lib) => {
      const value = await lib.space('list:a').seal('f', 'kiwi');
      await lib.search.put({ id: 'note-1', space: 'self:asha', kind: 'lists.item', text: 'persimmon plans', at: 1, url: '/lists/a' });
      return value;
    });
    expect(await second.run((lib) => lib.space('list:a').open('f', sealed))).toBe('kiwi');
    expect(await second.run(() => second.store.heldEpochs('list:a'))).not.toEqual([]);
    // This browser's in-memory keys, before.
    const session = await import('../account/session');
    const amk = session.currentSession()!.amk;
    const edSeed = session.currentDevice()!.edSeed;
    expect(amk.some((byte) => byte !== 0)).toBe(true);
    expect(await second.run((lib) => lib.search.query('persimmon'))).toHaveLength(1);

    await first.run((lib) => lib.removeDevice(secondId));
    await second.run(() => second.start.refreshState());

    expect(second.lib.e2ee.state.value).toBe('locked');
    expect(second.lib.e2ee.deviceId.value).toBeNull();
    expect(second.lib.e2ee.removed.value).toMatchObject({ user: 'asha', how: 'elsewhere' });
    expect(amk.every((byte) => byte === 0)).toBe(true);
    expect(edSeed.every((byte) => byte === 0)).toBe(true);
    // The device record, the space keys (with the push keys the service worker reads), the pins and the search index.
    expect((await second.idb.databases()).map((d) => d.name)).not.toContain('aird-e2ee');
    expect(await second.run(async (lib) => lib.search.query('persimmon').catch(() => []))).toEqual([]);
    await expect(second.run((lib) => lib.space('list:a').open('f', sealed))).rejects.toMatchObject({ code: 'locked' });
    // Nothing more is signed as the removed device.
    const before = server.calls.length;
    await second.run(() => second.start.refreshState());
    expect(server.calls.slice(before).every((call) => !call.headers['X-Aird-Device'])).toBe(true);
  });

  it('keeps saying so until it is set up again, then approving it as a new device clears it', async () => {
    const server = new FakeKeysServer();
    const { first, second, secondId } = await twoDevices(server);
    await first.run((lib) => lib.removeDevice(secondId));
    await first.run((lib) => lib.rotateNow());
    await second.run(() => second.start.refreshState());
    expect(second.lib.e2ee.removed.value?.how).toBe('elsewhere');
    // A reload of this tab: still said.
    second.start.stopStart();
    await second.run((lib) => lib.startE2EE());
    expect(second.lib.e2ee.removed.value?.how).toBe('elsewhere');
    // Approved again with the kit, as a new device: no longer said.
    await second.run((lib) => lib.unlockWithKit(first.words.join(' ')));
    expect(second.lib.e2ee.state.value).toBe('on');
    expect(second.lib.e2ee.deviceId.value).not.toBe(secondId);
    expect(second.lib.e2ee.removed.value).toBeNull();
    // "Set it up again" drops the note at once.
    await first.run((lib) => lib.removeDevice(second.lib.e2ee.deviceId.value!));
    await second.run(() => second.start.refreshState());
    expect(second.lib.e2ee.removed.value).not.toBeNull();
    second.lib.forgetRemoved();
    expect(second.lib.e2ee.removed.value).toBeNull();
  });

  it("someone else's note isn't shown to the next person in the tab", async () => {
    const server = new FakeKeysServer();
    const { first, second, secondId } = await twoDevices(server);
    await first.run((lib) => lib.removeDevice(secondId));
    await second.run(() => second.start.refreshState());
    const ben = track(await openBrowser(server, 'ben'));
    await ben.run((lib) => lib.startE2EE());
    expect(ben.lib.e2ee.removed.value).toBeNull();
  });
});

describe('message signatures and removed devices', () => {
  const message = { space: 'chat:c1', e: 1, iv: b64u(new Uint8Array(12).fill(1)), ct: b64u(new Uint8Array(40).fill(2)) };

  it('checks a message against the sending device, before and after its removal', async () => {
    const server = new FakeKeysServer();
    const ben = track(await personOn(server, 'ben'));
    const { second, secondId } = await twoDevices(server);
    const signed = await second.run((lib) => lib.signMessage(message));
    expect(signed.dev).toBe(secondId);
    const sentAt = Date.now();
    const check = (at: number, extra: Partial<typeof message> = {}) =>
      ben.run((lib) => lib.checkMessageSig({ ...message, ...extra, user: 'asha', dev: signed.dev, sig: signed.sig, at }));
    expect(await check(sentAt)).toBe('ok');
    expect(await check(sentAt, { ct: b64u(new Uint8Array(40).fill(3)) })).toBe('bad');
    expect(await ben.run((lib) => lib.checkMessageSig({ ...message, user: 'asha', dev: 'AAAAAAAAAAAAAAAAAAAAAA', sig: signed.sig, at: sentAt }))).toBe('unknown');

    await second.run((lib) => lib.signOutClear());
    ben.people.forgetPeople('asha');
    const found = await ben.run((lib) => lib.deviceOf('asha', secondId));
    expect(found).toMatchObject({ state: 'removed' });
    expect(found!.removedAt).toBeGreaterThanOrEqual(sentAt);
    expect(await check(sentAt)).toBe('ok');
    expect(await check(found!.removedAt! + 1)).toBe('after_removal');
    // The person's other keys still check.
    expect((await ben.run((lib) => lib.safetyNumber('asha'))).digits).not.toBe('');
  });

  it('a removed device the log says left earlier than the server claims uses the log', async () => {
    const server = new FakeKeysServer();
    const ben = track(await personOn(server, 'ben'));
    const { first, secondId } = await twoDevices(server);
    await first.run((lib) => lib.removeDevice(secondId));
    const logged = server.log.findLast((e) => e.kind === 'device-remove' && e.subject === secondId)!;
    server.devicesOf('asha').get(secondId)!.removedAt = logged.at + 60_000;
    ben.people.forgetPeople('asha');
    expect((await ben.run((lib) => lib.deviceOf('asha', secondId)))?.removedAt).toBe(logged.at);
  });
});
