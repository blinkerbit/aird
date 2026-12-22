// The shared people search: contacts (one hit per address, in one JMAP
// request) and Aird users, merged when an Aird user's address is a contact's.
import { afterEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { peopleSearch } from '@shell';

interface User {
  readonly username: string;
  readonly display_name?: string;
  readonly email?: string;
}

function server(users: readonly User[] = []): FakeJmap {
  const fake = new FakeJmap();
  fake.put('ContactCard', [
    { id: 'k1', name: { full: 'Ben Brooks' }, emails: { work: { address: 'ben@work.example', pref: 2 }, home: { address: 'ben@home.example', pref: 1 } } },
    { id: 'k2', name: { components: [{ kind: 'given', value: 'Bea' }, { kind: 'surname', value: 'Brant' }] }, emails: { e: { address: 'bea@example.com' } } },
    { id: 'k3', name: { full: 'Bert (phone only)' }, phones: { p: { number: '+1 555' } } },
    { id: 'k4', name: { full: 'Cleo Chen' }, emails: { e: { address: 'cleo@example.com' } } },
  ]);
  fake.route('GET', '/api/users/search', ({ url }) => {
    const q = url.searchParams.get('q') ?? '';
    return { users: users.filter((user) => user.username.includes(q) || (user.display_name ?? '').toLowerCase().includes(q.toLowerCase())) };
  });
  return fake;
}

const search = (text: string, limit = 10) => peopleSearch.search(null, text, { limit, signal: new AbortController().signal });
const jmapPosts = (fake: FakeJmap) => fake.requests.length;

afterEach(() => {
  stopEngine();
});

describe('people search', () => {
  it('finds contacts by name, one hit per address with the preferred first, in one request', async () => {
    const fake = server();
    startTestEngine({ server: fake });
    const hits = await search('b');
    expect(hits.map((hit) => hit.ref.id)).toEqual(['ben@home.example', 'ben@work.example', 'bea@example.com']);
    expect(hits[0]).toMatchObject({ title: 'Ben Brooks', subtitle: 'ben@home.example', icon: 'user', person: { name: 'Ben Brooks', email: 'ben@home.example' } });
    expect(hits[2]?.person).toEqual({ name: 'Bea Brant', email: 'bea@example.com' });
    // The query and its /get went together.
    expect(jmapPosts(fake)).toBe(1);
    expect(fake.requests[0]?.methodCalls.map(([name]) => name)).toEqual(['ContactCard/query', 'ContactCard/get']);
  });

  it('adds Aird users, and merges one whose address is a contact', async () => {
    startTestEngine({
      server: server([
        { username: 'cleo', display_name: 'Cleo Chen', email: 'cleo@example.com' },
        { username: 'clem', display_name: '' },
      ]),
    });
    const hits = await search('cle');
    expect(hits.map((hit) => hit.ref.id)).toEqual(['cleo@example.com', 'user:clem']);
    expect(hits[0]?.person).toEqual({ name: 'Cleo Chen', email: 'cleo@example.com', username: 'cleo', avatarUrl: '/api/avatar/cleo' });
    expect(hits[1]).toMatchObject({ title: 'clem', subtitle: '@clem', person: { username: 'clem', avatarUrl: '/api/avatar/clem' } });
  });

  it('tells two Aird users with the same name apart by @username and address', async () => {
    startTestEngine({
      server: server([
        { username: 'sam.k', display_name: 'Sam', email: 'sam.k@example.net' },
        { username: 'sam.r', display_name: 'Sam', email: 'sam.r@example.net' },
      ]),
    });
    const hits = await search('sam');
    expect(hits.map((hit) => [hit.title, hit.subtitle])).toEqual([
      ['Sam', '@sam.k · sam.k@example.net'],
      ['Sam', '@sam.r · sam.r@example.net'],
    ]);
  });

  it('keeps the half that answered, fails when neither does, and respects the limit', async () => {
    const fake = server([{ username: 'bob', display_name: 'Bob' }]);
    startTestEngine({ server: fake });
    fake.failMethod('ContactCard/query', 'serverFail');
    expect((await search('bo')).map((hit) => hit.ref.id)).toEqual(['user:bob']);
    expect(await search('b', 2)).toHaveLength(2);
    fake.route('GET', '/api/users/search', () => {
      throw new Error('down');
    });
    fake.failMethod('ContactCard/query', 'serverFail');
    await expect(search('bo')).rejects.toBeTruthy();
    expect(await search('   ')).toEqual([]);
  });
});
