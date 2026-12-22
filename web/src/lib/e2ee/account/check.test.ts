// The keyring check after an unlock (./check.ts): a server that wraps a
// keyring of its own to an unlock's public key, serves bundles the log doesn't
// have, slips in an unsigned unlock, or replaces the whole account under a
// device that pinned the real one, is refused with key_change and nothing is
// approved or kept. The legitimate paths (setup, reset, rotation elsewhere) still open.
import { afterEach, describe, expect, it } from 'vitest';
import { b64u, fromB64u } from '../crypto/bytes';
import { wrap } from '../crypto/kem';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, openBrowser, personOn, type Browser } from '../testing/browsers';
import { Keyring, makeBundle, newGen, sealKeyring, signBundle } from './keyring';
import { amkContext } from './unlocks';

let opened: Browser[] = [];
const track = <T extends Browser>(browser: T): T => {
  opened.push(browser);
  return browser;
};

afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

/** The server's own keyring, sealed under an AMK it wraps to the kit's public key. */
async function evilKeyring(server: FakeKeysServer) {
  const account = server.accounts.get('asha')!;
  const kit = account.unlocks.get('recovery/kit')!;
  const amk = crypto.getRandomValues(new Uint8Array(32));
  const keyring = new Keyring({ v: 1, user: 'asha', gens: [newGen(1, Date.now())] });
  account.keyring = await sealKeyring(amk, keyring.plain);
  account.unlocks.set('recovery/kit', { ...kit, wrap: await wrap(fromB64u(kit.pub), amk, amkContext('asha', 'recovery', 'kit')) });
  return keyring;
}

async function lockedBrowser(server: FakeKeysServer): Promise<Browser> {
  const browser = track(await openBrowser(server, 'asha'));
  await browser.run((lib) => lib.startE2EE());
  return browser;
}

const approvals = (server: FakeKeysServer) => server.calls.filter((c) => c.path.endsWith('/approve')).length;

describe('a keyring the account does not publish', () => {
  it('is refused when the server wraps its own keyring to the kit', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    await evilKeyring(server);
    const second = await lockedBrowser(server);
    const before = approvals(server);
    await expect(second.run((lib) => lib.unlockWithKit(first.words.join(' ')))).rejects.toMatchObject({ code: 'key_change' });
    expect(approvals(server)).toBe(before);
    expect(second.lib.e2ee.state.value).not.toBe('on');
    // Refused before this browser made or approved a device: only the first is active.
    expect([...server.devicesOf('asha').values()].filter((d) => d.state === 'active')).toHaveLength(1);
    expect(await second.run(() => second.store.getDevice())).toBeUndefined();
  });

  it('is refused when /me also serves matching bundles the key log never had', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const keyring = await evilKeyring(server);
    const keys = keyring.newest();
    server.accounts.get('asha')!.bundles = [signBundle(makeBundle('asha', keys), keys, null)];
    const second = await lockedBrowser(server);
    await expect(second.run((lib) => lib.unlockWithKit(first.words.join(' ')))).rejects.toMatchObject({ code: 'key_change' });
    expect(second.lib.e2ee.state.value).not.toBe('on');
  });

  it('is refused when an unlock method is not signed by the account', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const account = server.accounts.get('asha')!;
    const kit = account.unlocks.get('recovery/kit')!;
    account.unlocks.set('passkey/evil', { ...kit, kind: 'passkey', id: b64u(new Uint8Array(16).fill(7)), params: { salt: b64u(new Uint8Array(32)) }, sig: undefined });
    const second = await lockedBrowser(server);
    await expect(second.run((lib) => lib.unlockWithKit(first.words.join(' ')))).rejects.toMatchObject({ code: 'key_change' });
  });

  it('is refused on restart too: a device whose kept keys stop matching stays locked', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const account = server.accounts.get('asha')!;
    const genuine = account.bundles;
    const other = new Keyring({ v: 1, user: 'asha', gens: [newGen(1, 1)] }).newest();
    account.bundles = [signBundle(makeBundle('asha', other), other, null)];
    const again = track(await openBrowser(server, 'asha', { idb: first.idb }));
    await expect(again.run((lib) => lib.startE2EE())).rejects.toMatchObject({ code: 'key_change' });
    expect(again.lib.e2ee.state.value).toBe('locked');
    account.bundles = genuine;
    await again.run(() => again.start.refreshState());
    expect(again.lib.e2ee.state.value).toBe('on');
  });

  it("is refused when the whole account is replaced under a device that pinned the real one", async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const second = await lockedBrowser(server);
    await second.run((lib) => lib.unlockWithKit(first.words.join(' ')));
    expect(await second.run(() => second.store.getPin('asha'))).toBeTruthy();
    // The server starts a different account for asha, consistent in every way but the pin.
    server.accounts.delete('asha');
    server.devicesOf('asha').clear();
    for (let i = server.log.length - 1; i >= 0; i--) if (server.log[i]!.user === 'asha') server.log.splice(i, 1);
    const impostor = track(await personOn(server, 'asha'));
    await second.run(() => second.start.refreshState());
    expect(second.lib.e2ee.state.value).toBe('locked');
    await expect(second.run((lib) => lib.unlockWithKit(impostor.words.join(' ')))).rejects.toMatchObject({ code: 'key_change' });
    expect(second.lib.e2ee.state.value).not.toBe('on');
  });
});

describe('the account as it really is', () => {
  it('opens after a reset made on this device (the pin moves with it)', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    server.freshSignIn.add('asha');
    await first.run((lib) => lib.resetAccount());
    const again = track(await openBrowser(server, 'asha', { idb: first.idb }));
    await again.run((lib) => lib.startE2EE());
    expect(again.lib.e2ee.state.value).toBe('on');
  });

  it('opens after a rotation made elsewhere', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const second = await lockedBrowser(server);
    await second.run((lib) => lib.unlockWithKit(first.words.join(' ')));
    await first.run((lib) => lib.rotateNow());
    const again = track(await openBrowser(server, 'asha', { idb: second.idb }));
    await again.run((lib) => lib.startE2EE());
    expect(again.lib.e2ee.state.value).toBe('on');
    expect(server.accounts.get('asha')!.gen).toBe(2);
  });
});
