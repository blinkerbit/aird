// The account end to end against the fake server: turning it on, approving a
// second device by QR and by six words, unlocking by kit and passphrase,
// removing a device (rotation), restarting after a rotation elsewhere, the
// device-signed requests, the clock-skew retry, reset and sign-out.
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, openBrowser, personOn, type Browser } from '../testing/browsers';
import { b64u, fromB64u, utf8 } from '../crypto/bytes';
import { sha256 } from '../crypto/hash';
import { L } from '../crypto/label';
import { edVerifyRaw } from '../crypto/sign';

let opened: Browser[] = [];
const track = <T extends Browser>(browser: T): T => {
  opened.push(browser);
  return browser;
};

afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

describe('turning it on', () => {
  it('makes the account, the kit, the methods and this device', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha', { passphrase: 'correct horse battery' }));
    expect(asha.words).toHaveLength(24);
    expect(asha.lib.e2ee.state.value).toBe('on');
    const account = server.accounts.get('asha')!;
    expect([...account.unlocks.keys()].sort((a, b) => a.localeCompare(b))).toEqual(['passphrase/pass', 'recovery/kit']);
    expect(server.log.filter((e) => e.user === 'asha').map((e) => e.kind)).toEqual(['account', 'unlock-set', 'unlock-set', 'device-add']);
    const device = [...server.devicesOf('asha').values()][0]!;
    expect(device.state).toBe('active');
    expect(asha.lib.e2ee.deviceId.value).toBe(device.record.id);
    expect(device.record.name).toBe("asha's test browser");
    // Every unlock is signed by the account.
    for (const unlock of account.unlocks.values()) expect(unlock.sig?.ed).toBeTruthy();
  });

  it('signs every write with the device key (format §3.0)', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha'));
    const writes = server.calls.filter((c) => c.method !== 'GET');
    expect(writes.length).toBeGreaterThan(0);
    const record = [...server.devicesOf('asha').values()][0]!.record;
    for (const call of writes) {
      expect(call.headers['X-Aird-Device']).toBe(record.id);
      const [ts, sig] = call.headers['X-Aird-Device-Sig']!.split('.');
      const signed = L(`req|${call.method}|${call.path}|${ts}|${b64u(sha256(utf8(call.body ?? '')))}`);
      expect(edVerifyRaw(fromB64u(record.ed), signed, sig)).toBe(true);
    }
    for (const call of server.calls.filter((c) => c.method === 'GET')) {
      expect(call.headers['X-Aird-Device-Sig']).toBeUndefined();
    }
    expect(asha.lib.e2ee.state.value).toBe('on');
  });

  it('refuses a second setup', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha'));
    await expect(asha.run((lib) => lib.setUp({}))).rejects.toMatchObject({ code: 'exists' });
  });

  it('is disabled without the flag or without a client', async () => {
    const server = new FakeKeysServer();
    const off = track(await openBrowser(server, 'asha'));
    off.lib.configureE2EE({ flags: { e2ee: false } });
    await off.run((lib) => lib.startE2EE());
    expect(off.lib.e2ee.state.value).toBe('disabled');
    off.lib.configureE2EE({ flags: { e2ee: true } });
    await off.run((lib) => lib.startE2EE());
    expect(off.lib.e2ee.state.value).toBe('off');
  });
});

describe('a second device', () => {
  it('is approved from the first by QR code', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const second = track(await openBrowser(server, 'asha'));
    await second.run((lib) => lib.startE2EE());
    expect(second.lib.e2ee.state.value).toBe('locked');
    const shown = await second.run((lib) => lib.requestApproval());
    expect(second.lib.e2ee.state.value).toBe('pending');
    expect(shown.qr).toMatch(/^aird-approve:1:asha:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{22}$/);
    expect(shown.words).toHaveLength(6);

    const found = await first.run((lib) => lib.findPending({ qr: shown.qr }));
    expect(found?.id).toBe(second.lib.e2ee.deviceId.value);
    await first.run((lib) => lib.approve(found!));
    await second.run(() => second.start.refreshState());
    expect(second.lib.e2ee.state.value).toBe('on');
  });

  it('is found by its six words, in any case and spacing', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const second = track(await openBrowser(server, 'asha'));
    await second.run((lib) => lib.startE2EE());
    const shown = await second.run((lib) => lib.requestApproval());
    const typed = [shown.words.slice(0, 3).join('  ').toUpperCase(), ...shown.words.slice(3)];
    const found = await first.run((lib) => lib.findPending({ words: typed }));
    expect(found?.id).toBe(second.lib.e2ee.deviceId.value);
    const wrong = await first.run((lib) => lib.findPending({ words: ['abandon', 'abandon', 'abandon', 'abandon', 'abandon', 'abandon'] }));
    expect(wrong).toBeNull();
  });

  it('refuses a device whose keys the server swapped (fingerprint mismatch)', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const second = track(await openBrowser(server, 'asha'));
    await second.run((lib) => lib.startE2EE());
    const shown = await second.run((lib) => lib.requestApproval());
    const evil = track(await openBrowser(server, 'asha'));
    await evil.run((lib) => lib.startE2EE());
    await evil.run((lib) => lib.requestApproval());
    const evilRecord = server.devicesOf('asha').get(evil.lib.e2ee.deviceId.value!)!.record;
    const row = server.devicesOf('asha').get(second.lib.e2ee.deviceId.value!)!;
    row.record = { ...row.record, enc: evilRecord.enc, ed: evilRecord.ed };
    await expect(first.run((lib) => lib.findPending({ qr: shown.qr }))).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
    // Words for the swapped record don't match either.
    expect(await first.run((lib) => lib.findPending({ words: shown.words }))).toBeNull();
  });

  it('refuses a QR code for someone else', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    await expect(first.run((lib) => lib.findPending({ qr: 'aird-approve:1:ben:AAAAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA' }))).rejects.toMatchObject({ code: 'not_yours' });
  });

  it('unlocks with the recovery kit text and with the passphrase', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha', { passphrase: 'correct horse battery' }));
    const byKit = track(await openBrowser(server, 'asha'));
    await byKit.run((lib) => lib.startE2EE());
    const numbered = first.words.map((w, i) => String(i + 1) + '. ' + w.toUpperCase()).join('\n');
    const kit = `Aird recovery kit\nSite: aird.test\nUsername: asha\nDate: 2026-12-20\n\n${numbered}\n`;
    await byKit.run((lib) => lib.unlockWithKit(kit));
    expect(byKit.lib.e2ee.state.value).toBe('on');

    const byPass = track(await openBrowser(server, 'asha'));
    await byPass.run((lib) => lib.startE2EE());
    await expect(byPass.run((lib) => lib.unlockWithPassphrase('wrong horse'))).rejects.toMatchObject({ code: 'wrong_secret' });
    await byPass.run((lib) => lib.unlockWithPassphrase('correct horse battery'));
    expect(byPass.lib.e2ee.state.value).toBe('on');
    const approvedBy = server.log.filter((e) => e.kind === 'device-add');
    expect(approvedBy).toHaveLength(3);
  });

  it('refuses a kit with a bad checksum', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const other = track(await openBrowser(server, 'asha'));
    await other.run((lib) => lib.startE2EE());
    const words = [...first.words];
    words[0] = words[0] === 'abandon' ? 'ability' : 'abandon';
    await expect(other.run((lib) => lib.unlockWithKit(words.join(' ')))).rejects.toMatchObject({ code: 'bad_kit' });
  });
});

describe('removing a device and rotating', () => {
  it('rotates: new generation, every method and device wrapped again, the removed one cut off', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha', { passphrase: 'correct horse battery' }));
    const second = track(await openBrowser(server, 'asha'));
    const third = track(await openBrowser(server, 'asha'));
    for (const browser of [second, third]) {
      await browser.run((lib) => lib.startE2EE());
      await browser.run((lib) => lib.unlockWithKit(first.words.join(' ')));
    }
    const oldUnlock = server.accounts.get('asha')!.unlocks.get('passphrase/pass')!;
    await first.run((lib) => lib.removeDevice(second.lib.e2ee.deviceId.value!));
    await first.run(() => first.lib.rotateNow());
    const account = server.accounts.get('asha')!;
    expect(account.gen).toBe(2);
    expect(account.unlocks.get('passphrase/pass')!.wrap).not.toEqual(oldUnlock.wrap);
    expect(server.log.some((e) => e.kind === 'rotate' && e.subject === '2')).toBe(true);
    // The third browser restarts: its kept AMK is stale; the server's wrap opens the new one.
    await third.run(() => third.start.refreshState());
    expect(third.lib.e2ee.state.value).toBe('on');
    // The removed browser is told so and clears itself.
    await second.run(() => second.start.refreshState().catch(() => undefined));
    expect(second.lib.e2ee.state.value).not.toBe('on');
    // The passphrase still unlocks after the rotation.
    const fourth = track(await openBrowser(server, 'asha'));
    await fourth.run((lib) => lib.startE2EE());
    await fourth.run((lib) => lib.unlockWithPassphrase('correct horse battery'));
    expect(fourth.lib.e2ee.state.value).toBe('on');
  });

  it('refuses to carry over an unlock method the account never signed', async () => {
    const server = new FakeKeysServer();
    const first = track(await personOn(server, 'asha'));
    const account = server.accounts.get('asha')!;
    const kit = account.unlocks.get('recovery/kit')!;
    account.unlocks.set('passphrase/pass', { ...kit, kind: 'passphrase', id: 'pass', sig: undefined });
    await expect(first.run((lib) => lib.rotateNow())).rejects.toMatchObject({ code: 'unlock_unsigned' });
    expect(account.gen).toBe(1);
  });
});

describe('clock skew, reset and sign-out', () => {
  it('signs again with the server clock after a stale refusal', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha'));
    const from = server.calls.length;
    server.skewMs = 20 * 60_000;
    // This browser's copy of api.ts (the module graph openBrowser made last).
    const { setServerTimeProbe } = await import('../api');
    setServerTimeProbe(() => Promise.resolve(Date.now() + server.skewMs));
    await asha.run((lib) => lib.newRecoveryKit());
    // Whichever write came first after the clock moved (background migrations may beat
    // this one) was refused as stale and sent again, signed afresh with the server's time.
    const ts = (c: (typeof server.calls)[number]) => Number(c.headers['X-Aird-Device-Sig']!.split('.')[0]);
    const writes = server.calls.slice(from).filter((c) => c.method !== 'GET');
    const fresh = (c: (typeof writes)[number]) => Math.abs(ts(c) - (Date.now() + server.skewMs)) < 60_000;
    const refused = writes.findIndex((c) => !fresh(c));
    expect(refused).toBeGreaterThanOrEqual(0);
    const retry = writes[refused + 1]!;
    expect(retry.path).toBe(writes[refused]!.path);
    expect(retry.headers['X-Aird-Device-Sig']).not.toBe(writes[refused]!.headers['X-Aird-Device-Sig']);
    expect(fresh(retry)).toBe(true);
    const unlocks = writes.filter((c) => c.path === '/api/keys/unlocks');
    expect(fresh(unlocks.at(-1)!)).toBe(true);
    expect(writes.filter((c) => !fresh(c))).toHaveLength(1);
  });

  it('reset needs a fresh sign-in, then starts over at generation 1', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha'));
    await expect(asha.run((lib) => lib.resetAccount())).rejects.toMatchObject({ code: 'fresh_sign_in' });
    server.freshSignIn.add('asha');
    const { words } = await asha.run((lib) => lib.resetAccount());
    expect(words).toHaveLength(24);
    expect(server.log.filter((e) => e.user === 'asha').map((e) => e.kind)).toContain('reset');
    expect(asha.lib.e2ee.state.value).toBe('on');
  });

  it('sign-out deletes the database', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha'));
    await asha.run((lib) => lib.signOutClear());
    const names = await asha.idb.databases();
    expect(names.map((d) => d.name)).not.toContain('aird-e2ee');
    expect(asha.lib.e2ee.state.value).toBe('disabled');
  });

  it('a locked kit opens with its code only', async () => {
    const server = new FakeKeysServer();
    const asha = track(await personOn(server, 'asha'));
    const blob = await asha.run((lib) => lib.kitBlob(asha.words, 'ABCDE FGHJK'));
    expect(blob.startsWith('aird-kit:1:')).toBe(true);
    expect(await asha.run((lib) => lib.openKitBlob(blob, 'abcde-fghjk'))).toEqual(asha.words);
    await expect(asha.run((lib) => lib.openKitBlob(blob, 'ABCDE FGHJM'))).rejects.toMatchObject({ code: 'bad_code' });
    expect(await asha.run((lib) => lib.emailKit(blob))).toEqual({ sentTo: 'a***@example.test' });
    expect(asha.lib.confirmKitWord(asha.words, 3, ` ${asha.words[3]!.toUpperCase()} `)).toBe(true);
    expect(asha.lib.confirmKitWord(asha.words, 3, 'nope')).toBe(false);
  });
});
