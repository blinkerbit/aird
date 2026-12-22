// "Encrypt my stored mail" across the two sections that share it, with the
// real lib/e2ee against its fake keys server: Profile → Mail makes the key,
// seals it in the person's self space and signs the attestation; Mail opens
// the sealed key and reads mail encrypted to it, and another person's browser
// checks the published key before encrypting to it. Attestations signed the
// way Profile did before lib/e2ee had signAsMe still check, and new ones check
// the old way: the signed bytes are the same. The /api/mail/e2ee routes are a
// small fake here (the server's own tests are tests/next/mail/test_e2ee_routes.py).
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKeysServer } from '../src/lib/e2ee/testing/fake-server';
import { closeAll, personOn, type Browser } from '../src/lib/e2ee/testing/browsers';
import { hverify } from '../src/lib/e2ee/crypto/sign';
import { signPub } from '../src/lib/e2ee/people/verify';
import { turnOn, type MailSwitch, type Signer } from '../src/apps/profile/pages/mail-e2ee/setup';
import { openKeys } from '../src/apps/mail/e2ee/mykey';
import { checkPublished, keyHash, type Checker } from '../src/apps/mail/e2ee/recipients';
import type { MailE2EEState, PublishedKey } from '../src/apps/mail/e2ee/api';
import { encryptMessage } from '../src/apps/mail/e2ee/mime';
import { encryptTo, makeKey } from '../src/apps/mail/e2ee/pgp';
import { decryptEntity } from '../src/apps/mail/e2ee/open';

const enc = new TextEncoder();

/** What /api/mail/e2ee keeps for one person (no checks beyond what the test looks at). */
class FakeMailRoutes {
  state: MailSwitch = { state: 'off', ready: true, available: true, mailbox: true, address: 'Asha@example.net', fp: '', keyType: '', warnings: [], existing: false, onAt: null, offAt: null, keys: [] };
  attest = new Map<string, PublishedKey['attest']>();
  refuse = new Set<string>();
  calls: string[] = [];

  handle(method: string, path: string, body: Record<string, unknown> | undefined): unknown {
    this.calls.push(`${method} ${path}`);
    if (method === 'GET' && path === '/api/mail/e2ee') return this.state;
    if (method === 'POST' && path === '/api/mail/e2ee/keys') {
      const key = { fp: String(body?.fp), algo: String(body?.algo), publicKey: String(body?.publicKey), sealed: String(body?.sealed), created: Date.now(), used: false };
      this.state = { ...this.state, keys: [...this.state.keys, key] };
      this.attest.set(key.fp, body?.attest as PublishedKey['attest']);
      return { fp: key.fp, created: key.created };
    }
    if (method === 'POST' && path === '/api/mail/e2ee/on') {
      const key = this.state.keys.find((item) => item.fp === body?.fp);
      if (!key || this.refuse.has(key.algo)) {
        this.state = { ...this.state, keys: this.state.keys.filter((item) => item !== key) };
        throw Object.assign(new Error('Unsupported key'), { status: 422, reason: 'key_rejected' });
      }
      if (body?.confirm !== 'ENCRYPT') throw Object.assign(new Error('confirm'), { status: 422, reason: 'malformed' });
      this.state = { ...this.state, state: 'on', fp: key.fp, existing: body.existing === true, onAt: Date.now(), keys: this.state.keys.map((item) => (item === key ? { ...item, used: true } : item)) };
      return this.state;
    }
    throw new Error(`fake mail routes: ${method} ${path}`);
  }

  published(): PublishedKey {
    const key = this.state.keys.find((item) => item.fp === this.state.fp)!;
    return { address: 'asha@example.net', user: 'asha', fp: key.fp, algo: key.algo as PublishedKey['algo'], publicKey: key.publicKey, attest: this.attest.get(key.fp)! };
  }
}

function libFor(browser: Browser, routes: FakeMailRoutes) {
  return {
    space: browser.lib.space,
    signAsMe: browser.lib.signAsMe,
    runMigrations: () => Promise.resolve(),
    keysRequest: <T,>(method: string, path: string, json?: unknown): Promise<T> =>
      path.startsWith('/api/mail/e2ee')
        ? Promise.resolve().then(() => routes.handle(method, path, json as Record<string, unknown> | undefined) as T)
        : browser.lib.keysRequest<T>(method, path, json),
  };
}

function checkerFor(browser: Browser): Checker {
  return { checkSignedBy: browser.lib.checkSignedBy };
}

/**
 * Profile's signer before signAsMe, as it was (2026-12-20): the newest
 * generation from the session, hsign under 'mail-pgp', the gen in the record.
 * Run inside the signing browser before another opens, so the imports are its copy.
 */
async function oldSigner(): Promise<Signer> {
  const [{ requireSession }, { hsign }] = await Promise.all([import('../src/lib/e2ee/account/session'), import('../src/lib/e2ee/crypto/sign')]);
  return (record) => {
    const keys = requireSession().keyring.newest();
    const signed = { ...record, gen: keys.gen };
    return Promise.resolve({ gen: keys.gen, sig: hsign(keys.sign, 'mail-pgp', signed) });
  };
}

/** Mail's check before checkSignedBy, as it was: the owner trusted, then hverify against their bundle of that gen. */
function oldCheckerFor(browser: Browser): Checker {
  return {
    checkSignedBy: async (user, gen, label, record, sig) => {
      const owner = await browser.people.person(user);
      const bundle = owner.bundles.find((item) => item.gen === gen);
      return owner.trusted && !!bundle && hverify(signPub(bundle), label, record, sig);
    },
  };
}

let opened: Browser[] = [];
afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

async function ashaOn(routes: FakeMailRoutes, server: FakeKeysServer, sign?: () => Promise<Signer>): Promise<Browser> {
  const asha = await personOn(server, 'asha');
  opened.push(asha);
  server.setMembers('self:asha', ['asha']);
  // Asha's turn-on runs before any other browser opens (each one gets its own copy of lib/e2ee).
  routes.state = await asha.run(async () => turnOn(libFor(asha, routes), routes.state, { user: 'asha', name: 'Asha', existing: true, ...(sign ? { sign: await sign() } : {}) }));
  return asha;
}

describe('encrypt my stored mail, end to end', () => {
  it('makes a v6 key, seals it in the self space, and Mail opens mail encrypted to it', async () => {
    const server = new FakeKeysServer();
    const routes = new FakeMailRoutes();
    const asha = await ashaOn(routes, server);

    expect(routes.state.state).toBe('on');
    expect(routes.state.existing).toBe(true);
    const [key] = routes.state.keys;
    expect(key?.algo).toBe('curve25519-v6');
    expect(asha.lib.isSealed(key?.sealed)).toBe(true);
    expect(key?.sealed).not.toContain('PRIVATE');
    expect(server.migrations.get('asha')?.get('mail')).toMatchObject({ state: 'todo' });

    const attest = routes.attest.get(key!.fp)!;
    expect(attest.record).toMatchObject({ v: 1, user: 'asha', address: 'asha@example.net', fp: key!.fp, gen: 1 });
    expect(attest.record.keyHash).toBe(await keyHash(key!.publicKey));

    // Mail on Asha's device opens the sealed key and reads mail encrypted to her.
    const mine = await asha.run(() => openKeys(asha.lib, 'asha', routes.state as MailE2EEState));
    expect(mine.keys).toHaveLength(1);
    expect(mine.current).toBe(key!.publicKey);
    const raw = enc.encode('From: ben@example.net\r\nTo: asha@example.net\r\nSubject: Hi\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSecret plan\r\n');
    const sealed = await encryptMessage(raw, (inner) => encryptTo(inner, [key!.publicKey]));
    const armored = /-----BEGIN PGP MESSAGE-----[\s\S]+?-----END PGP MESSAGE-----/.exec(new TextDecoder().decode(sealed))![0];
    const message = await decryptEntity(enc.encode(armored), mine.keys);
    expect(message.text?.trim()).toBe('Secret plan');

    // Ben checks Asha's published key before encrypting to it; a changed record fails.
    const ben = await personOn(server, 'ben');
    opened.push(ben);
    const published = routes.published();
    expect(await ben.run(() => checkPublished(published, 'asha@example.net', checkerFor(ben)))).toBe(true);
    const moved = { ...published, attest: { ...published.attest, record: { ...published.attest.record, address: 'ben@example.net' } } };
    expect(await ben.run(() => checkPublished(moved, 'asha@example.net', checkerFor(ben)))).toBe(false);
    const swapped = { ...published, publicKey: (await makeKey('asha@example.net', 'Not Asha')).publicKey };
    expect(await ben.run(() => checkPublished(swapped, 'asha@example.net', checkerFor(ben)))).toBe(false);

    // Ben can't open Asha's sealed key: the self space is hers alone.
    const theirs = await ben.run(() => openKeys(ben.lib, 'asha', routes.state as MailE2EEState));
    expect(theirs.keys).toHaveLength(0);
  });

  it('falls back to the v4 form when the mail server refuses v6, and reuses the key next time', async () => {
    const server = new FakeKeysServer();
    const routes = new FakeMailRoutes();
    routes.refuse.add('curve25519-v6');
    const asha = await ashaOn(routes, server);
    expect(routes.state.state).toBe('on');
    expect(routes.state.keys.map((key) => key.algo)).toEqual(['curve25519-v4']);
    expect(routes.state.fp).toMatch(/^[0-9a-f]{40}$/);

    // Off, then on again: the same key, nothing new made.
    routes.state = { ...routes.state, state: 'off', fp: '' };
    routes.calls = [];
    routes.state = await asha.run(() => turnOn(libFor(asha, routes), routes.state, { user: 'asha', name: 'Asha', existing: false }));
    expect(routes.calls).toEqual(['POST /api/mail/e2ee/on']);
    expect(routes.state.keys).toHaveLength(1);
  });

  it('keeps checking attestations signed the old way, and new ones check the old way', async () => {
    const server = new FakeKeysServer();
    const before = new FakeMailRoutes();
    const asha = await ashaOn(before, server, oldSigner);
    const old = before.published();
    expect(old.attest.record).toMatchObject({ v: 1, user: 'asha', address: 'asha@example.net', gen: 1 });

    const now = new FakeMailRoutes();
    now.state = await asha.run(() => turnOn(libFor(asha, now), now.state, { user: 'asha', name: 'Asha', existing: false }));
    const fresh = now.published();

    const ben = await personOn(server, 'ben');
    opened.push(ben);
    // Old attestation, new check (what Mail does now) and old check.
    expect(await ben.run(() => checkPublished(old, 'asha@example.net', checkerFor(ben)))).toBe(true);
    expect(await ben.run(() => checkPublished(old, 'asha@example.net', oldCheckerFor(ben)))).toBe(true);
    // New attestation (signAsMe), old check.
    expect(await ben.run(() => checkPublished(fresh, 'asha@example.net', oldCheckerFor(ben)))).toBe(true);
    // The old signature over a changed record fails the new check.
    const changed = { ...old, attest: { ...old.attest, record: { ...old.attest.record, at: old.attest.record.at + 1 } } };
    expect(await ben.run(() => checkPublished(changed, 'asha@example.net', checkerFor(ben)))).toBe(false);
  });
});
