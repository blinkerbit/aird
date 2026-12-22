// Tags end to end against a stand-in lib/e2ee whose "sealing" can be read
// back: names opened on the device (overview, a tag's view, sealed titles,
// fallback words for names nobody here can open), names sealed on rename and
// on create (then again with the new id), a shared tag whose people aren't all
// on staying readable, nothing changing with the flag off, and the migration.
import { signal } from '@preact/signals';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { forgetE2EE } from '@kit/e2ee/lib';
import type { MigrateContext } from '@lib/e2ee';
import { toasts } from '@kit/toast';
import type { Items, MyTag, Overview } from '../data/api';
import { createTag, getItems, getOverview, updateTag } from '../data/api';
import { FakeTags, nav, renderScreen, seedTags, warmUp, who } from '../fixtures';
import migrate from './migrate';
import { forgetOpened } from './names';
import { forgetTried } from './save';

vi.mock('@shell', async (importOriginal) => (await import('../fixtures')).mockShell(await importOriginal()));

// ---- a stand-in lib/e2ee: "sealed" values carry their space, field and text, so tests read them back.
const lib = vi.hoisted(() => {
  const enc = (value: unknown) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
  const dec = (text: string): [string, string, string] =>
    JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0)))) as [string, string, string];
  const state: { value: string } = { value: 'on' };
  return {
    state,
    /** Spaces that are end to end (ensure() is true). */
    e2e: new Set<string>(),
    /** Spaces whose keys this device holds. */
    keys: new Set<string>(),
    calls: [] as string[],
    seal: (space: string, field: string, text: string) => `e2e1.1.AAAAAAAAAAAAAAAA.${enc([space, field, text])}`,
    read: (sealed: string) => dec(sealed.split('.')[3] ?? ''),
  };
});

vi.mock('@lib/e2ee', () => {
  const state = signal(lib.state.value);
  const space = (id: string) => ({
    id,
    status: signal({ e2e: lib.e2e.has(id), ready: lib.e2e.has(id), waiting: lib.e2e.has(id) ? [] : ['ben'], epoch: 1 }),
    refresh: () => Promise.resolve(),
    ensure: () => {
      lib.calls.push(`ensure ${id}`);
      return Promise.resolve(lib.e2e.has(id));
    },
    seal: (field: string, text: string) => {
      lib.calls.push(`seal ${id} ${field}`);
      if (!lib.e2e.has(id)) return Promise.reject(new Error('no_key'));
      return Promise.resolve(lib.seal(id, field, text));
    },
    open: (field: string, sealed: string) => {
      const [where, sealedField, text] = lib.read(sealed);
      if (where !== id || sealedField !== field || !lib.keys.has(id)) return Promise.reject(new Error('no_key'));
      return Promise.resolve(text);
    },
  });
  return {
    e2ee: {
      get state() {
        state.value = lib.state.value;
        return state;
      },
    },
    space,
    openSafe: async (handle: ReturnType<typeof space>, field: string, value: string) => {
      try {
        return await handle.open(field, value);
      } catch {
        return '🔒';
      }
    },
  };
});

let tags: FakeTags;
let sealPosts: { tags: { id: number; name: string; nameSpace: string; version: string }[] }[] = [];

function start(seed: (fake: FakeTags) => void = seedTags) {
  const server = new FakeJmap();
  tags = new FakeTags();
  seed(tags);
  tags.serve(server);
  sealPosts = [];
  server.route('POST', '/api/next/tags/seal', (request) => {
    const body = request.body as (typeof sealPosts)[number];
    sealPosts.push(body);
    const stale = body.tags.filter((item) => item.version === 'renamed').map((item) => item.id);
    for (const item of body.tags) {
      if (stale.includes(item.id)) continue;
      tags.tags = tags.tags.map((tag) => (tag.id === item.id ? { ...tag, name: item.name, nameSpace: item.nameSpace } : tag));
    }
    return { sealed: body.tags.map((item) => item.id).filter((id) => !stale.includes(id)), stale, skipped: [], refused: [] };
  });
  startTestEngine({ server });
}

const sentBodies = (method: string, path: string) => tags.calls.filter((call) => call.method === method && call.path === path).map((call) => call.body as Record<string, unknown>);
const zero = { files: 0, polls: 0, lists: 0, meetings: 0 };
const mine = (id: number, name: string, extra: Partial<MyTag> = {}): MyTag => ({ id, name, color: 'teal', people: [], groups: [], except: [], counts: zero, createdAt: '2026-12-10T10:00:00Z', version: `v${id}`, ...extra });

describe('tags end to end', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    who.e2ee = true;
    lib.state.value = 'on';
    lib.e2e.clear();
    lib.keys.clear();
    lib.calls = [];
    lib.e2e.add('self:ana');
    lib.keys.add('self:ana');
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    forgetE2EE();
    forgetOpened();
    forgetTried();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
    who.e2ee = false;
  });

  it('opens sealed names on the device, and shows words, never ciphertext, for the rest', async () => {
    lib.e2e.add('tag:7');
    lib.keys.add('tag:7');
    start((fake) => {
      fake.tags = [mine(1, lib.seal('self:ana', 'tag:1:name', 'Taxes'), { nameSpace: 'self:ana' }), mine(2, 'Work'), mine(3, lib.seal('self:ana', 'tag:name', 'New one'), { nameSpace: 'self:ana' })];
      fake.shared = [
        { id: 7, name: lib.seal('tag:7', 'tag:7:name', 'Trip'), nameSpace: 'tag:7', owner: 'ben', color: 'rose', counts: zero },
        { id: 8, name: '🔒 Tag', nameLocked: true, owner: 'cleo', color: 'rose', counts: zero },
      ];
    });
    const overview: Overview = await getOverview();
    expect(overview.tags.map((tag) => [tag.name, tag.sealed ?? false, tag.sealedField ?? ''])).toEqual([
      ['New one', true, 'tag:name'],
      ['Taxes', true, 'tag:1:name'],
      ['Work', false, ''],
    ]);
    expect(overview.shared.map((tag) => [tag.name, tag.locked ?? false])).toEqual([
      ['Trip', false],
      ['🔒 A tag from cleo', true],
    ]);
    expect(JSON.stringify(overview)).not.toContain('e2e1.');

    const poll = lib.seal('poll:p1', 'question', 'Where to?');
    const items: Items = { tag: { id: 1, name: lib.seal('self:ana', 'tag:1:name', 'Taxes'), nameSpace: 'self:ana', owner: 'ana', mine: true, color: 'teal' }, files: [], polls: [{ key: 'p1', title: poll, url: '/polls?id=p1', exists: true, titleSpace: 'poll:p1', titleField: 'question' }], lists: [], meetings: [] };
    tags.items.set(1, items);
    let opened = await getItems(1);
    expect(opened.tag.name).toBe('Taxes');
    expect(opened.polls[0]).toMatchObject({ title: '🔒 Locked', locked: true });
    lib.keys.add('poll:p1');
    forgetOpened();
    opened = await getItems(1);
    expect(opened.polls[0]?.title).toBe('Where to?');
  });

  it('seals a new name in your own space, then again with the tag’s id', async () => {
    start();
    const made = await createTag({ name: 'Taxes' });
    const [posted] = sentBodies('POST', '/api/next/tags');
    expect(posted?.['nameSpace']).toBe('self:ana');
    expect(lib.read(String(posted?.['name']))).toEqual(['self:ana', 'tag:name', 'Taxes']);
    const [again] = sentBodies('PATCH', `/api/next/tags/${made.id}`);
    expect(lib.read(String(again?.['name']))).toEqual(['self:ana', `tag:${made.id}:name`, 'Taxes']);
    expect(made.name).toBe('Taxes');
  });

  it('seals a rename from the dialog; a shared tag whose people aren’t all on stays readable', async () => {
    start((fake) => {
      seedTags(fake);
      fake.tags = fake.tags.map((tag) => (tag.id === 2 ? { ...tag, name: lib.seal('self:ana', 'tag:2:name', 'Work'), nameSpace: 'self:ana' } : tag));
    });
    await renderScreen('/tags?tag=2');
    const view = await screen.findByRole('article');
    fireEvent.click(await within(view).findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit tag' });
    const field = within(dialog).getByRole('textbox', { name: /Name/ });
    expect((field as HTMLInputElement).value).toBe('Work');
    fireEvent.input(field, { target: { value: 'Office' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sentBodies('PATCH', '/api/next/tags/2').length).toBeGreaterThan(0));
    const [renamed] = sentBodies('PATCH', '/api/next/tags/2');
    expect(lib.read(String(renamed?.['name']))).toEqual(['self:ana', 'tag:2:name', 'Office']);
    expect(renamed?.['nameSpace']).toBe('self:ana');

    // Family (1) is shared with ben, who isn't on: its space isn't end to end, so the new name goes readable.
    const family = tags.tags.find((tag) => tag.id === 1)!;
    await updateTag(1, { name: 'Home' }, family);
    const [home] = sentBodies('PATCH', '/api/next/tags/1');
    expect(home).toEqual({ name: 'Home' });
    expect(lib.calls).toContain('ensure tag:1');
    // Once it is, the same rename is sealed there.
    lib.e2e.add('tag:1');
    await updateTag(1, { name: 'House' }, family);
    const house = sentBodies('PATCH', '/api/next/tags/1').at(-1);
    expect(lib.read(String(house?.['name']))).toEqual(['tag:1', 'tag:1:name', 'House']);
  });

  it('puts names right in the background: a shared tag sealed only for you moves to its own space', async () => {
    lib.e2e.add('tag:4');
    start((fake) => {
      fake.tags = [mine(4, lib.seal('self:ana', 'tag:4:name', 'Family'), { nameSpace: 'self:ana', people: ['ben'], nameReseal: true })];
    });
    await renderScreen('/tags');
    await waitFor(() => expect(sentBodies('PATCH', '/api/next/tags/4')).toHaveLength(1));
    const [moved] = sentBodies('PATCH', '/api/next/tags/4');
    expect(moved?.['nameSpace']).toBe('tag:4');
    expect(lib.read(String(moved?.['name']))).toEqual(['tag:4', 'tag:4:name', 'Family']);
  });

  it('changes nothing with the flag off', async () => {
    who.e2ee = false;
    start();
    const overview = await getOverview();
    expect(overview.tags.map((tag) => tag.name)).toEqual(['Family', 'Work']);
    await createTag({ name: 'Taxes' });
    expect(sentBodies('POST', '/api/next/tags')).toEqual([{ name: 'Taxes' }]);
    expect(sentBodies('PATCH', '/api/next/tags/10')).toEqual([]);
    expect(lib.calls).toEqual([]);
  });

  it('migrates your plain names in batches of 50, resumably, leaving shared ones that can’t be sealed yet', async () => {
    start((fake) => {
      fake.tags = [
        ...Array.from({ length: 59 }, (_, n) => mine(n + 1, `Tag ${n + 1}`)),
        mine(60, 'Shared', { people: ['ben'] }),
        mine(61, lib.seal('self:ana', 'tag:61:name', 'Done already'), { nameSpace: 'self:ana' }),
        mine(62, 'Renamed meanwhile', { version: 'renamed' }),
      ];
    });
    const progress: [number, number | null, unknown][] = [];
    const ctx: MigrateContext = {
      signal: new AbortController().signal,
      saved: null,
      progress: (done, total, note) => {
        progress.push([done, total, note]);
        return Promise.resolve();
      },
    };
    await migrate(ctx);
    expect(sealPosts.map((post) => post.tags.length)).toEqual([50, 10, 1]);
    const first = sealPosts[0]!.tags[0]!;
    expect(lib.read(first.name)).toEqual(['self:ana', 'tag:1:name', 'Tag 1']);
    expect(first).toMatchObject({ id: 1, nameSpace: 'self:ana', version: 'v1' });
    // Shared with ben (not on): not sent. The renamed one was read again once and sent again.
    expect(sealPosts.flatMap((post) => post.tags.map((item) => item.id))).not.toContain(60);
    expect(progress.map(([done, total]) => [done, total])).toEqual([
      [50, 61],
      [61, 61],
      [61, 61],
    ]);
    expect(progress[1]?.[2]).toEqual({ after: 62 });

    // Again from where it got to: nothing left past tag 62.
    sealPosts = [];
    await migrate({ ...ctx, saved: { after: 62 } });
    expect(sealPosts).toEqual([]);
  });
});
