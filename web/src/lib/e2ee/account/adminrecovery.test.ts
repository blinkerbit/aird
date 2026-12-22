// Admin recovery for managed accounts (docs/e2ee-admin-recovery.md, format
// §3.2) against the fake server: the admin's key and kit, every device check
// on the key and the pin, the lock added silently, swapped (with a rotation)
// or refused, setup carrying it, recovery with the kit onto a new device, and
// rotation carrying the lock over.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64u, fromB64u } from '../crypto/bytes';
import { kid } from '../crypto/hash';
import { unwrap, wrap } from '../crypto/kem';
import { randomBytes } from '../crypto/random';
import { hsign, hverify } from '../crypto/sign';
import { logBody } from '../people/log';
import { closeAll, openBrowser, personOn, type Browser } from '../testing/browsers';
import { FakeKeysServer } from '../testing/fake-server';
import type { AdminKeyRecord, SignedBundle } from '../types';
import type * as AdminKeyModule from './adminkey';
import { secretToWords, wordsToSecret } from './kit';
import { Keyring, newGen, sealKeyring, type GenKeys } from './keyring';
import type * as SessionModule from './session';
import { amkContext, unlockKeyPair } from './unlocks';

let opened: Browser[] = [];
const track = <T extends Browser>(browser: T): T => {
  opened.push(browser);
  return browser;
};

afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

const pubOf = (b: SignedBundle['bundle']) => ({ ed: fromB64u(b.ed), pq: fromB64u(b.pq) });
/** What `fn` threw (null when it didn't). */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** The pub a kit's words give. */
async function kitPub(words: string | readonly string[]): Promise<string> {
  return b64u((await unlockKeyPair('admin', wordsToSecret(words))).publicKey);
}

interface Admin {
  readonly root: Browser;
  /** root's newest account keys, from root's own module copy. */
  keys(): GenKeys;
  /** root makes a new key, saved as the server's current one. */
  newKey(): Promise<{ words: string[]; id: string; kitText: string }>;
}

/** An admin, 'root', with encryption on and a first recovery key. */
async function adminWithKey(server: FakeKeysServer): Promise<Admin & { first: { words: string[]; id: string; kitText: string } }> {
  server.admins.add('root');
  const root = track(await personOn(server, 'root'));
  // The module graph personOn just made: root's own copy of the session.
  const session: typeof SessionModule = await import('./session');
  const admin: Admin = {
    root,
    keys: () => session.currentSession()!.keyring.newest(),
    async newKey() {
      await tick(); // a later `created` than the key before
      const made = await root.run((lib) => lib.createAdminKey());
      await root.run(() => made.save());
      return made;
    },
  };
  return { ...admin, first: await admin.newKey() };
}

/** A record for a fresh key pair, signed by root's keys (not posted, so not in the key log). */
async function forged(admin: Admin, over: Partial<AdminKeyRecord> = {}) {
  const pair = await unlockKeyPair('admin', randomBytes(32));
  const keys = admin.keys();
  const record: AdminKeyRecord = { v: 1, id: kid(pair.publicKey), pub: b64u(pair.publicKey), created: Date.now(), by: 'root', gen: keys.gen, ...over };
  return { record, sig: hsign(keys.sign, 'admin-key', record) };
}

/** A person's browser and that browser's copy of ./adminkey. */
async function personWithModule(server: FakeKeysServer, user: string): Promise<{ browser: Browser & { words: string[] }; adminkey: typeof AdminKeyModule }> {
  const browser = track(await personOn(server, user));
  const adminkey: typeof AdminKeyModule = await import('./adminkey');
  return { browser, adminkey };
}

const adminLocks = (server: FakeKeysServer, user: string) => [...server.accounts.get(user)!.unlocks.values()].filter((u) => u.kind === 'admin');

describe('the admin recovery key', () => {
  it('createAdminKey makes the kit; save() signs the record with the admin account and logs it', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    const { words, id, kitText } = admin.first;
    expect(words).toHaveLength(24);
    const pub = await kitPub(words);
    expect(id).toBe(kid(fromB64u(pub)));
    const lines = kitText.split('\n');
    expect(lines.slice(0, 3)).toEqual(['Aird admin recovery kit', 'Site: aird.test', `Key: ${id}`]);
    expect(lines[3]).toMatch(/^Made: \d{4}-\d{2}-\d{2}$/);
    expect(lines[4]).toBe(words.join(' '));
    // The kit's whole text gives the same key back.
    expect(await kitPub(kitText)).toBe(pub);

    const current = server.currentAdminKey()!;
    expect(current.record).toMatchObject({ v: 1, id, pub, by: 'root', gen: 1 });
    const rootBundle = server.accounts.get('root')!.bundles[0]!.bundle;
    expect(hverify(pubOf(rootBundle), 'admin-key', current.record, current.sig)).toBe(true);
    const entry = server.log.find((e) => e.kind === 'admin-key');
    expect(entry).toMatchObject({ user: 'root', subject: id, body: logBody(current.record) });
    // The admin's device pinned the key it made.
    expect(await admin.root.run(() => admin.root.store.getAdminPin('root'))).toEqual({ id, pub, created: current.record.created });
  });

  it('save() is refused for someone who is not an admin', async () => {
    const server = new FakeKeysServer();
    const ben = track(await personOn(server, 'ben'));
    const made = await ben.run((lib) => lib.createAdminKey());
    await expect(ben.run(() => made.save())).rejects.toMatchObject({ status: 403 });
    expect(server.currentAdminKey()).toBeNull();
  });

  it('a device refuses a key when any check fails (§2.3 1–3)', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    const { browser: asha, adminkey } = await personWithModule(server, 'asha');
    const good = server.currentAdminKey()!;
    const check = (key: unknown) => asha.run(() => adminkey.checkAdminKey(key as never));
    const refused = { code: 'admin_key_refused' };
    expect(await check(good)).toEqual(good.record);

    // 1. id must be kid(pub), and pub 1216 bytes.
    await expect(check({ ...good, record: { ...good.record, id: 'A'.repeat(22) } })).rejects.toMatchObject(refused);
    const short = new Uint8Array(32).fill(7);
    await expect(check(await forged(admin, { pub: b64u(short), id: kid(short) }))).rejects.toMatchObject(refused);
    await expect(check({ ...good, record: { ...good.record, pub: '!!' } })).rejects.toMatchObject(refused);
    // 2. Both halves of the signature, by the signer's bundle at record.gen.
    await expect(check({ ...good, record: { ...good.record, created: good.record.created + 1 } })).rejects.toMatchObject(refused);
    const other = hsign(admin.keys().sign, 'admin-key', { ...good.record, created: 1 });
    await expect(check({ ...good, sig: { ed: good.sig.ed, pq: other.pq } })).rejects.toMatchObject(refused);
    await expect(check({ ...good, sig: { ed: other.ed, pq: good.sig.pq } })).rejects.toMatchObject(refused);
    await expect(check(await forged(admin, { gen: 2 }))).rejects.toMatchObject(refused);
    await expect(check({ ...good, record: { ...good.record, by: 'nobody' } })).rejects.toMatchObject(refused);
    // 3. In the signer's key log, with the record's own body.
    await expect(check(await forged(admin))).rejects.toMatchObject(refused);
    const sameId = { ...good.record, created: good.record.created + 5 };
    await expect(check({ record: sameId, sig: hsign(admin.keys().sign, 'admin-key', sameId) })).rejects.toMatchObject(refused);
    // Not a record at all.
    await expect(check({ record: null, sig: good.sig })).rejects.toMatchObject(refused);
  });

  it('pins the key: first sight, the same id, a newer logged swap; an older or unlogged one is refused (§2.3 4)', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    const { browser: asha, adminkey } = await personWithModule(server, 'asha');
    const accept = () => asha.run(() => adminkey.acceptAdminKey('asha', server.currentAdminKey()!));
    const pin = () => asha.run(() => asha.store.getAdminPin('asha'));
    const first = server.currentAdminKey()!.record;
    expect(await pin()).toBeUndefined();
    expect((await accept()).verdict).toBe('new');
    expect(await pin()).toEqual({ id: first.id, pub: first.pub, created: first.created });
    expect((await accept()).verdict).toBe('same');

    // A newer key, signed and in root's key log: accepted, and the pin moves.
    const second = await admin.newKey();
    expect((await accept()).verdict).toBe('swap');
    expect((await pin())?.id).toBe(second.id);

    // An older key, even signed and logged, is refused, and the pin stays.
    const older = await forged(admin, { created: first.created - 1000 });
    await admin.root.run((lib) => lib.keysRequest('POST', '/api/keys/admin/key', older));
    expect(server.currentAdminKey()!.record.id).toBe(older.record.id);
    await expect(accept()).rejects.toMatchObject({ code: 'admin_key_refused' });
    expect((await pin())?.id).toBe(second.id);

    // A newer one the key log doesn't have is refused too.
    const unlogged = await forged(admin, { created: Date.now() + 60_000 });
    for (const key of server.adminKeys) key.retiredAt ??= Date.now();
    server.adminKeys.push({ ...unlogged, retiredAt: null });
    await expect(accept()).rejects.toMatchObject({ code: 'admin_key_refused' });
    expect((await pin())?.id).toBe(second.id);
  });
});

describe('the admin lock on a managed account', () => {
  it('setUp includes it, signed by the person and opened by the kit', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    const asha = track(await personOn(server, 'asha'));
    const [lock] = adminLocks(server, 'asha');
    expect(lock).toMatchObject({ kind: 'admin', id: admin.first.id, pub: await kitPub(admin.first.words) });
    expect(typeof lock!.params['created']).toBe('number');
    const bundle = server.accounts.get('asha')!.bundles[0]!.bundle;
    const signed = { v: 1, user: 'asha', kind: 'admin', id: lock!.id, params: lock!.params, pub: lock!.pub };
    expect(hverify(pubOf(bundle), 'unlock', signed, lock!.sig)).toBe(true);
    expect(server.log.some((e) => e.user === 'asha' && e.kind === 'unlock-set' && e.subject === `admin/${admin.first.id}`)).toBe(true);
    const pair = await unlockKeyPair('admin', wordsToSecret(admin.first.words));
    const amk = await unwrap(pair.secretKey, lock!.wrap, amkContext('asha', 'admin', lock!.id));
    expect(amk).toHaveLength(32);
    expect(await asha.run(() => asha.store.getAdminPin('asha'))).toMatchObject({ id: admin.first.id });
    expect(await asha.run((lib) => lib.syncAdminLock())).toBe('none');
  });

  it('setUp of a managed account fails when the key is refused (the server wants the lock)', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = await forged(admin);
    for (const key of server.adminKeys) key.retiredAt = Date.now();
    server.adminKeys.push({ ...fake, retiredAt: null });
    server.managed.add('asha');
    const asha = track(await openBrowser(server, 'asha'));
    await asha.run((lib) => lib.startE2EE());
    await expect(asha.run((lib) => lib.setUp({}))).rejects.toMatchObject({ message: 'admin_unlock_missing', status: 422 });
    expect(server.accounts.has('asha')).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('is added silently to an account that was on before it was managed', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    const asha = track(await personOn(server, 'asha'));
    expect(await asha.run((lib) => lib.syncAdminLock())).toBe('none');
    expect(adminLocks(server, 'asha')).toEqual([]);
    server.managed.add('asha');
    // The next /me refresh adds it, with nothing to show.
    await asha.run(() => asha.start.refreshState());
    await vi.waitFor(() => expect(adminLocks(server, 'asha').map((u) => u.id)).toEqual([admin.first.id]));
    expect(server.accounts.get('asha')!.gen).toBe(1);
    expect(await asha.run((lib) => lib.syncAdminLock())).toBe('none');
  });

  it("syncAdminLock says 'added' when it adds the lock itself", async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    const asha = track(await personOn(server, 'asha'));
    server.managed.add('asha');
    expect(await asha.run((lib) => lib.syncAdminLock())).toBe('added');
    expect(adminLocks(server, 'asha').map((u) => u.id)).toEqual([admin.first.id]);
    expect(server.accounts.get('asha')!.gen).toBe(1);
  });

  it("swaps to a new key and rotates the account ('swapped'); the old kit then opens nothing", async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    const asha = track(await personOn(server, 'asha'));
    const second = await admin.newKey();
    expect(await asha.run((lib) => lib.syncAdminLock())).toBe('swapped');
    expect(adminLocks(server, 'asha').map((u) => u.id)).toEqual([second.id]);
    expect(server.accounts.get('asha')!.gen).toBe(2);
    expect(server.log.some((e) => e.user === 'asha' && e.kind === 'unlock-remove' && e.subject === `admin/${admin.first.id}`)).toBe(true);
    expect(server.log.some((e) => e.user === 'asha' && e.kind === 'rotate' && e.subject === '2')).toBe(true);
    expect(asha.lib.e2ee.state.value).toBe('on');
    // The old kit doesn't open the account; the new one does, at generation 2.
    await expect(admin.root.run((lib) => lib.openRecovery('asha', admin.first.kitText))).rejects.toMatchObject({ code: 'kit_wrong' });
    const recovery = await admin.root.run((lib) => lib.openRecovery('asha', second.kitText));
    expect(recovery.user).toBe('asha');
    recovery.close();
  });

  it("refuses a key the admin's key log doesn't have: no lock, nothing shown ('refused')", async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    const asha = track(await personOn(server, 'asha'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = await forged(admin, { created: Date.now() + 60_000 });
    for (const key of server.adminKeys) key.retiredAt = Date.now();
    server.adminKeys.push({ ...fake, retiredAt: null });
    const before = server.calls.filter((c) => c.path === '/api/keys/unlocks').length;
    expect(await asha.run((lib) => lib.syncAdminLock())).toBe('refused');
    expect(server.calls.filter((c) => c.path === '/api/keys/unlocks')).toHaveLength(before);
    expect(adminLocks(server, 'asha').map((u) => u.id)).toEqual([admin.first.id]);
    expect(server.accounts.get('asha')!.gen).toBe(1);
    expect(warn).toHaveBeenCalled();
  });

  it('rotation re-wraps the admin lock and carries it over unchanged', async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    const asha = track(await personOn(server, 'asha'));
    const before = adminLocks(server, 'asha')[0]!;
    await asha.run((lib) => lib.rotateNow());
    expect(server.accounts.get('asha')!.gen).toBe(2);
    const after = adminLocks(server, 'asha')[0]!;
    expect(after.wrap).not.toEqual(before.wrap);
    expect({ ...after, wrap: null }).toEqual({ ...before, wrap: null });
    // It opens the new AMK: recovery approves a device for generation 2.
    const recovery = await admin.root.run((lib) => lib.openRecovery('asha', admin.first.kitText));
    recovery.close();
  });
});

describe('recovering a managed account with the kit', () => {
  async function lostEverything(server: FakeKeysServer) {
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    const old = track(await personOn(server, 'asha'));
    await old.run((lib) => lib.rotateNow());
    const fresh = track(await openBrowser(server, 'asha'));
    await fresh.run((lib) => lib.startE2EE());
    const shown = await fresh.run((lib) => lib.requestApproval());
    return { admin, fresh, shown };
  }

  it('approves the new device: a cert from the person’s newest keys and an AMK wrap for it', async () => {
    const server = new FakeKeysServer();
    const { admin, fresh, shown } = await lostEverything(server);
    const deviceId = fresh.lib.e2ee.deviceId.value!;
    const recovery = await admin.root.run((lib) => lib.openRecovery('asha', admin.first.words.join(' ')));
    expect(recovery.pending.map((d) => d.id)).toEqual([deviceId]);
    expect(recovery.find({ words: shown.words })?.id).toBe(deviceId);
    expect(recovery.find({ words: ['abandon', 'abandon', 'abandon', 'abandon', 'abandon', 'abandon'] })).toBeNull();
    expect(thrown(() => recovery.find({ qr: 'aird-approve:1:ben:AAAAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA' }))).toMatchObject({ code: 'not_yours' });
    const found = recovery.find({ qr: shown.qr })!;
    await admin.root.run(() => recovery.approve(found));

    const call = server.calls.find((c) => c.method === 'POST' && c.path === '/api/keys/admin/recover/asha/approve')!;
    const rootDevice = [...server.devicesOf('root').values()][0]!.record.id;
    expect(call.headers['X-Aird-Device']).toBe(rootDevice);
    expect(call.headers['X-Aird-Device-Sig']).toMatch(/^\d+\./);
    const row = server.devicesOf('asha').get(deviceId)!;
    expect(row.state).toBe('active');
    expect(server.approvedBy.get(deviceId)).toBe('admin:root');
    const account = server.accounts.get('asha')!;
    const newest = account.bundles.at(-1)!.bundle;
    expect(newest.gen).toBe(2);
    expect(hverify(pubOf(newest), 'device', row.record, row.cert)).toBe(true);
    // The person's new device opens the account with its wrap, every check passing.
    await fresh.run(() => fresh.start.refreshState());
    expect(fresh.lib.e2ee.state.value).toBe('on');

    // close() wipes it: nothing more is approved.
    recovery.close();
    await expect(admin.root.run(() => recovery.approve(found))).rejects.toMatchObject({ code: 'locked' });
  });

  it('refuses a device whose keys the server swapped', async () => {
    const server = new FakeKeysServer();
    const { admin, fresh, shown } = await lostEverything(server);
    const row = server.devicesOf('asha').get(fresh.lib.e2ee.deviceId.value!)!;
    row.record = { ...row.record, enc: b64u((await unlockKeyPair('admin', randomBytes(32))).publicKey) };
    const recovery = await admin.root.run((lib) => lib.openRecovery('asha', admin.first.kitText));
    expect(thrown(() => recovery.find({ qr: shown.qr }))).toMatchObject({ code: 'fingerprint_mismatch' });
    expect(recovery.find({ words: shown.words })).toBeNull();
    recovery.close();
  });

  it("wrong kit: 'kit_wrong'; no lock: 'no_lock'", async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    track(await personOn(server, 'asha'));
    track(await personOn(server, 'ben'));
    const open = (user: string, kit: string) => admin.root.run((lib) => lib.openRecovery(user, kit));
    const words = [...admin.first.words];
    words[0] = words[0] === 'abandon' ? 'ability' : 'abandon';
    await expect(open('asha', words.join(' '))).rejects.toMatchObject({ code: 'kit_wrong' });
    await expect(open('asha', 'not a kit')).rejects.toMatchObject({ code: 'kit_wrong' });
    await expect(open('asha', secretToWords(randomBytes(32)).join(' '))).rejects.toMatchObject({ code: 'kit_wrong' });
    // ben isn't managed; carol has no account at all.
    await expect(open('ben', admin.first.kitText)).rejects.toMatchObject({ code: 'no_lock' });
    await expect(open('carol', admin.first.kitText)).rejects.toMatchObject({ code: 'no_lock' });
  });

  it("refuses a keyring the person's key log doesn't name ('key_change')", async () => {
    const server = new FakeKeysServer();
    const admin = await adminWithKey(server);
    server.managed.add('asha');
    track(await personOn(server, 'asha'));
    // The server knows the key's pub: it can wrap an AMK of its own to it, for a keyring of its own.
    const account = server.accounts.get('asha')!;
    const lock = account.unlocks.get(`admin/${admin.first.id}`)!;
    const amk = randomBytes(32);
    account.keyring = await sealKeyring(amk, new Keyring({ v: 1, user: 'asha', gens: [newGen(1, Date.now())] }).plain);
    account.unlocks.set(`admin/${admin.first.id}`, { ...lock, wrap: await wrap(fromB64u(lock.pub), amk, amkContext('asha', 'admin', lock.id)) });
    await expect(admin.root.run((lib) => lib.openRecovery('asha', admin.first.kitText))).rejects.toMatchObject({ code: 'key_change' });
  });
});
