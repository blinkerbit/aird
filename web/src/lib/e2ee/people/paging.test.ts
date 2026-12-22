// The key log in pages (A's /people `log` + `logNext`, then /log/<user>?after=):
// every page is read before anything is checked; a pin keeps the verified head
// and its facts, so the next check asks only for newer entries; a log that
// forks after the head, or rolls back to older keys, is a key change.
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKeysServer } from '../testing/fake-server';
import { closeAll, openBrowser, personOn, type Browser } from '../testing/browsers';
import { checkChain, factsOf, logBody, logEntryHash } from './log';
import { verifyPerson } from './verify';
import type { LogEntry } from '../api';

let opened: Browser[] = [];
const track = <T extends Browser>(browser: T): T => {
  opened.push(browser);
  return browser;
};

afterEach(async () => {
  await closeAll(opened);
  opened = [];
});

/** Ben's account with a long log: setup plus a few rotations (each adds an entry). */
async function benWithLongLog(server: FakeKeysServer, rotations = 3) {
  const ben = track(await personOn(server, 'ben'));
  for (let i = 0; i < rotations; i++) await ben.run((lib) => lib.rotateNow());
  return ben;
}

const peopleCalls = (server: FakeKeysServer) => server.calls.filter((c) => c.path.startsWith('/api/keys/people'));
const logCalls = (server: FakeKeysServer) => server.calls.filter((c) => c.path.startsWith('/api/keys/log/'));

describe('reading the log in pages', () => {
  it('follows logNext to the end before checking', async () => {
    const server = new FakeKeysServer();
    server.logPage = 2;
    await benWithLongLog(server);
    const asha = track(await personOn(server, 'asha'));
    const before = logCalls(server).length;
    asha.people.forgetPeople();
    const ben = await asha.run(() => asha.people.person('ben', { fresh: true }));
    expect(ben).toMatchObject({ broken: null, trusted: true, change: null });
    expect(ben.newest?.gen).toBe(4);
    const pages = logCalls(server).slice(before);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(pages[0]!.path).toMatch(/^\/api\/keys\/log\/ben\?after=\d+$/);
  });

  it('asks only for entries after the pinned head next time, and still trusts', async () => {
    const server = new FakeKeysServer();
    server.logPage = 2;
    const benBrowser = await benWithLongLog(server, 1);
    const asha = track(await personOn(server, 'asha'));
    await asha.run(() => asha.people.person('ben', { fresh: true }));
    const pin = await asha.run(() => asha.store.getPin('ben'));
    expect(pin?.facts?.['account|1']).toBeTruthy();
    await benBrowser.run((lib) => lib.rotateNow());
    const ben = await asha.run(() => asha.people.person('ben', { fresh: true }));
    expect(ben).toMatchObject({ broken: null, trusted: true });
    expect(ben.newest?.gen).toBe(3);
    expect(ben.from).toEqual({ seq: pin!.logSeq, hash: pin!.logHash });
    expect(peopleCalls(server).at(-1)!.path).toContain(`after_ben=${pin!.logSeq}`);
    const moved = await asha.run(() => asha.store.getPin('ben'));
    expect(moved!.logSeq).toBeGreaterThan(pin!.logSeq);
  });

  it('checks the whole log when the server sends it from the start anyway', async () => {
    const server = new FakeKeysServer();
    await benWithLongLog(server, 1);
    const asha = track(await personOn(server, 'asha'));
    await asha.run(() => asha.people.person('ben', { fresh: true }));
    server.ignoreAfter = true;
    const ben = await asha.run(() => asha.people.person('ben', { fresh: true }));
    expect(ben).toMatchObject({ broken: null, trusted: true, from: null });
  });

  it('a log that forks after the pinned head is a key change', async () => {
    const server = new FakeKeysServer();
    const benBrowser = await benWithLongLog(server, 1);
    const asha = track(await personOn(server, 'asha'));
    await asha.run(() => asha.people.person('ben', { fresh: true }));
    await benBrowser.run((lib) => lib.rotateNow());
    // The server rewrites ben's newest entry so it no longer follows the pinned head.
    const mine = server.log.filter((e) => e.user === 'ben');
    const last = mine.at(-1)!;
    const forked = { ...last, prev: logEntryHash({ ...last, body: logBody('elsewhere') }) };
    server.log[server.log.indexOf(last)] = { ...forked, hash: logEntryHash(forked) };
    const ben = await asha.run(() => asha.people.person('ben', { fresh: true }));
    expect(ben.trusted).toBe(false);
    expect(ben.change?.kind).toBe('broken');
    expect(await asha.run((lib) => lib.keyChanges())).toEqual([expect.objectContaining({ user: 'ben', kind: 'broken' })]);
  });

  it('older keys passed off as current (a rollback under the pin) are refused', async () => {
    const server = new FakeKeysServer();
    const benBrowser = await benWithLongLog(server, 1);
    const asha = track(await personOn(server, 'asha'));
    const account = server.accounts.get('ben')!;
    const olderBundles = [...account.bundles];
    await benBrowser.run((lib) => lib.rotateNow());
    await asha.run(() => asha.people.person('ben', { fresh: true }));
    // The server now serves generation 2 as the newest, and no new log entries.
    account.bundles = olderBundles;
    const ben = await asha.run(() => asha.people.person('ben', { fresh: true }));
    expect(ben.broken).toBe('newest bundle not in the log');
    expect(ben.trusted).toBe(false);
  });

  it("this device's own account opens with a paged log, and again from its head", async () => {
    const server = new FakeKeysServer();
    server.logPage = 2;
    const first = track(await personOn(server, 'asha'));
    await first.run((lib) => lib.rotateNow());
    const second = track(await openBrowser(server, 'asha'));
    await second.run(async (lib) => {
      await lib.startE2EE();
      await lib.unlockWithKit(first.words.join(' '));
    });
    expect(second.lib.e2ee.state.value).toBe('on');
    const again = track(await openBrowser(server, 'asha', { idb: second.idb }));
    await again.run((lib) => lib.startE2EE());
    expect(again.lib.e2ee.state.value).toBe('on');
    expect(peopleCalls(server).at(-1)!.path).toMatch(/after_asha=\d+/);
  });

  it('refuses a logNext that goes backwards', async () => {
    const server = new FakeKeysServer();
    server.logPage = 2;
    await benWithLongLog(server);
    const asha = track(await personOn(server, 'asha'));
    const http = server.http('asha');
    asha.lib.configureE2EE({
      http: {
        request: async <T>(url: string, options?: Parameters<typeof http.request>[1]): Promise<T> => {
          const answer = await http.request<T>(url, options);
          if (url.startsWith('/api/keys/log/')) return { ...(answer as object), logNext: 1 } as T;
          return answer;
        },
      },
    });
    asha.people.forgetPeople();
    await expect(asha.run(() => asha.people.person('ben', { fresh: true }))).rejects.toThrow(/logNext went backwards/);
  });
});

describe('continuing a chain from a head', () => {
  const entry = (seq: number, prev: string, kind = 'device-add', subject = `d${seq}`) => {
    const fields = { seq, user: 'ben', kind, subject, body: logBody({ seq }), prev, at: 1000 + seq };
    return { ...fields, hash: logEntryHash(fields) } as LogEntry;
  };

  it('accepts entries that chain on from the head, refuses ones that do not', () => {
    const a = entry(1, '');
    const b = entry(2, a.hash);
    const c = entry(3, b.hash);
    expect(checkChain('ben', [c], { seq: 2, hash: b.hash }).ok).toBe(true);
    expect(checkChain('ben', [], { seq: 2, hash: b.hash }).ok).toBe(true);
    expect(checkChain('ben', [c], { seq: 2, hash: a.hash }).ok).toBe(false);
    expect(checkChain('ben', [b, c], { seq: 2, hash: b.hash }).ok).toBe(false);
    expect(checkChain('ben', [c]).ok).toBe(false);
  });

  it('facts keep the newest entry per kind and subject', () => {
    const a = entry(1, '', 'device-add', 'x');
    const b = entry(2, a.hash, 'device-remove', 'x');
    const c = entry(3, b.hash, 'device-add', 'x');
    const facts = factsOf([c], factsOf([a, b]));
    expect(facts['device-add|x']?.seq).toBe(3);
    expect(facts['device-remove|x']?.seq).toBe(2);
  });

  it('verifyPerson with no new entries keeps the head and its facts', () => {
    const answer = { user: 'ben', state: 'off' as const };
    expect(verifyPerson(answer, { head: { seq: 1, hash: 'h' }, facts: {} })).toMatchObject({ state: 'off', broken: null });
  });
});
