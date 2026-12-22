// Self-signed data for sections (signAsMe, checkSignedBy) and the lookups
// sections use from the index (person, isOn): a signature checks for anyone
// with the signer's keys, and fails for a changed record, another
// generation, a key change not accepted yet, or a label the format uses.
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, personOn, type Browser } from '../testing/browsers';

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

describe('signAsMe and checkSignedBy', () => {
  it('signs with the newest generation, and others check it against that generation', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    const made = await asha!.run((lib) => lib.signAsMe('mail-pgp', (gen) => ({ v: 1, user: 'asha', address: 'asha@aird.test', gen })));
    expect(made.gen).toBe(1);
    expect(made.record).toEqual({ v: 1, user: 'asha', address: 'asha@aird.test', gen: 1 });
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', made.gen, 'mail-pgp', made.record, made.sig))).toBe(true);
    // The signer checks her own from her keyring.
    expect(await asha!.run((lib) => lib.checkSignedBy('asha', made.gen, 'mail-pgp', made.record, made.sig))).toBe(true);
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', made.gen, 'mail-pgp', { ...made.record, address: 'x@aird.test' }, made.sig))).toBe(false);
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', 2, 'mail-pgp', made.record, made.sig))).toBe(false);
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', made.gen, 'profile', made.record, made.sig))).toBe(false);
    expect(await ben!.run((lib) => lib.checkSignedBy('ben', made.gen, 'mail-pgp', made.record, made.sig))).toBe(false);
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', made.gen, 'mail-pgp', made.record, null))).toBe(false);
    const plain = await asha!.run((lib) => lib.signAsMe('profile', { name: 'Asha' }));
    expect(plain.record).toEqual({ name: 'Asha' });
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', plain.gen, 'profile', { name: 'Asha' }, plain.sig))).toBe(true);
  });

  it('refuses the labels the format signs with, and a key change not accepted yet', async () => {
    const server = new FakeKeysServer();
    const [asha, ben] = await people(server, 'asha', 'ben');
    for (const label of ['epoch', 'device', 'bundle', 'bundle-next', 'unlock', 'Mail', 'a|b', '']) {
      await expect(asha!.run((lib) => lib.signAsMe(label, {}))).rejects.toThrow(TypeError);
      await expect(ben!.run((lib) => lib.checkSignedBy('asha', 1, label, {}, null))).rejects.toThrow(TypeError);
    }
    const made = await asha!.run((lib) => lib.signAsMe('mail-pgp', { v: 1 }));
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', 1, 'mail-pgp', { v: 1 }, made.sig))).toBe(true);
    server.freshSignIn.add('asha');
    await asha!.run((lib) => lib.resetAccount());
    const after = await asha!.run((lib) => lib.signAsMe('mail-pgp', { v: 1 }));
    ben!.people.forgetPeople();
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', after.gen, 'mail-pgp', { v: 1 }, after.sig))).toBe(false);
    await ben!.run((lib) => lib.acceptKeyChange('asha'));
    expect(await ben!.run((lib) => lib.checkSignedBy('asha', after.gen, 'mail-pgp', { v: 1 }, after.sig))).toBe(true);
  });
});

describe('person and isOn from the index', () => {
  it('says who has encryption on', async () => {
    const server = new FakeKeysServer();
    const [asha] = await people(server, 'asha', 'ben');
    expect(await asha!.run((lib) => lib.isOn('ben'))).toBe(true);
    expect(await asha!.run((lib) => lib.isOn('nobody'))).toBe(false);
    const ben = await asha!.run((lib) => lib.person('ben'));
    expect(ben).toMatchObject({ user: 'ben', state: 'on', trusted: true, broken: null });
  });
});
