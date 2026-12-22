// Meetings end to end on the device: sealed titles opened (and indexed for
// search), a new invite-only meeting made without its title then sealed, edits
// sealed, the "started" push, and the plain path whenever the flag is off or
// the space can't be end to end.
import { signal } from '@preact/signals';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { forgetE2EE } from '@kit/e2ee/lib';
import type * as Shell from '@shell';
import { FakeServer } from '../test-server';
import { getMeeting, listMeetings, meetingSession } from './api';
import { saveEdit, saveNew, sealIfDue, forgetTried } from './save';
import { forgetOpened, startedPush } from './sealed';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
const me = vi.hoisted(() => {
  const flags: Record<string, boolean> = {};
  return { flags };
});
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<typeof Shell>()), useMe: () => ({ username: 'ana', flags: me.flags }) }));

/** A stand-in lib/e2ee: "sealing" is base64url with a fixed iv, so tests can read what was sent. */
const fake = vi.hoisted(() => {
  const spaces = new Map<string, { e2e: boolean; ready: boolean }>();
  const calls: string[] = [];
  const puts: unknown[] = [];
  const people: Record<string, string> = {};
  return { spaces, calls, puts, people, state: null as unknown as { value: string } };
});

const PAD = '::padding-to-22-chars';

function b64(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function unb64(value: string): string {
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}
/** What the fake seals `text` to. */
function sealedOf(text: string): string {
  const ct = b64(text + PAD);
  return `e2e1.1.AAAAAAAAAAAAAAAA.${ct}`;
}

vi.mock('@lib/e2ee', () => {
  const handle = (id: string) => {
    const known = () => fake.spaces.get(id) ?? { e2e: false, ready: false };
    return {
      id,
      status: { get value() { return { e2e: known().e2e, ready: known().ready, waiting: [], epoch: known().e2e ? 1 : 0 }; } },
      refresh: () => Promise.resolve(),
      ensure: () => {
        fake.calls.push(`ensure ${id}`);
        const now = known();
        if (now.ready && !now.e2e) fake.spaces.set(id, { e2e: true, ready: true });
        return Promise.resolve(known().e2e);
      },
      seal: (field: string, text: string) => {
        fake.calls.push(`seal ${id} ${field}`);
        if (!known().e2e) return Promise.reject(new Error('no_key'));
        return Promise.resolve(sealedOf(text));
      },
      sealPush: (n: { title: string; body: string; url?: string }) => {
        fake.calls.push(`push ${id} ${n.title} | ${n.body} | ${n.url ?? ''}`);
        return Promise.resolve({ v: 1, space: id, e: 1, iv: 'AAAAAAAAAAAAAAAA', ct: b64(JSON.stringify(n)) });
      },
    };
  };
  return {
    e2ee: { state: { get value() { return fake.state.value; }, subscribe: () => () => undefined } },
    space: handle,
    openSafe: (_handle: unknown, _field: string, value: string) => {
      const ct = value.split('.')[3] ?? '';
      return Promise.resolve(unb64(ct).replace(PAD, ''));
    },
    search: { put: (doc: unknown) => { fake.puts.push(doc); return Promise.resolve(); } },
    keysRequest: (_method: string, path: string) => {
      const names = new URLSearchParams(path.split('?')[1] ?? '').getAll('u');
      return Promise.resolve({ people: names.map((user) => ({ user, state: fake.people[user] ?? 'off' })) });
    },
  };
});

let server: FakeServer;

beforeEach(() => {
  server = new FakeServer();
  engine.http = server.http;
  me.flags = { e2ee: true };
  fake.state = signal('on');
  fake.spaces.clear();
  fake.calls.length = 0;
  fake.puts.length = 0;
  for (const key of Object.keys(fake.people)) delete fake.people[key];
  forgetOpened();
  forgetTried();
  forgetE2EE();
});

const ROW = { organizer: 'ana', visibility: 'private', kind: 'now', state: 'ready', created_at: '2026-12-20T09:00:00Z', expires_at: '2026-12-22T09:00:00Z', ended_at: null, live: true };
const START = Date.parse('2026-12-22T09:30:00Z');
const END = Date.parse('2026-12-22T10:00:00Z');

describe('opening sealed titles', () => {
  it('opens them on the device and puts them in the search index', async () => {
    server.route('GET', '/api/meet', () => ({
      meets: [
        { ...ROW, id: 'm1', slug: 'k7qx2m9pza', title: sealedOf('Board pay review'), e2e: true },
        { ...ROW, id: 'm2', slug: 'retro', title: 'Retro' },
      ],
    }));
    const [sealed, plain] = await listMeetings();
    expect(sealed).toMatchObject({ id: 'm1', title: 'Board pay review', e2e: true, locked: false, sealedTitle: sealedOf('Board pay review') });
    expect(plain).toMatchObject({ id: 'm2', title: 'Retro', e2e: false, sealedTitle: '' });
    expect(fake.puts).toEqual([{ id: 'meet:m1', space: 'meet:m1', kind: 'meet', title: 'Board pay review', text: 'Board pay review', at: Date.parse(ROW.created_at), url: '/meet?id=m1' }]);
    // Opened once a tab: the next answer puts nothing again.
    await listMeetings();
    expect(fake.puts).toHaveLength(1);
  });

  it('says the title is encrypted when the device has nothing to open it with', async () => {
    me.flags = {};
    server.route('GET', '/api/meet/m1', () => ({ ...ROW, id: 'm1', slug: 'k7qx2m9pza', title: sealedOf('Board pay review'), e2e: true, participants: ['bo'] }));
    const meeting = await getMeeting('m1');
    expect(meeting).toMatchObject({ e2e: true, locked: true, sealedTitle: sealedOf('Board pay review') });
    expect(meeting.title).not.toContain('Board');
    expect(fake.puts).toEqual([]);
  });

  it('reads the old Android marker as end to end', async () => {
    server.route('GET', '/api/meet', () => ({ meets: [{ ...ROW, id: 'm1', slug: 'x', title: 'Plain', e2e: 'required-app-update' }] }));
    const [meeting] = await listMeetings();
    expect(meeting?.e2e).toBe(true);
  });
});

describe('making a meeting end to end', () => {
  it('sends no title, then the sealed one with a sealed invite', async () => {
    fake.people['bo'] = 'on';
    fake.spaces.set('meet:m3', { e2e: false, ready: true });
    server.route('POST', '/api/meet', () => ({ ...ROW, id: 'm3', slug: 'k7qx2m9pza', title: '', kind: 'scheduled', title_pending: true, e2e_ready: true, join_path: '/meet/k7qx2m9pza' }));
    server.route('PATCH', '/api/meet/m3', ({ body }) => ({ ...ROW, id: 'm3', slug: 'k7qx2m9pza', kind: 'scheduled', title: (body as { title: string }).title, e2e: true, participants: ['bo'] }));
    const meeting = await saveNew(
      { title: 'Board pay review', visibility: 'private', participants: ['bo'] },
      { start: START, end: END, timeZone: 'UTC', guests: ['bo', 'guest@example.com'], notify: true },
      'ana',
    );
    const [post, patch] = server.writes();
    expect(post?.body).toMatchObject({ e2e: true, visibility: 'private', participants: ['bo'], schedule: { guests: ['bo', 'guest@example.com'], notify: true } });
    expect(post?.body).not.toHaveProperty('title');
    expect(JSON.stringify(post?.body)).not.toContain('Board');
    expect(patch).toMatchObject({ method: 'PATCH', path: '/api/meet/m3', body: { title: sealedOf('Board pay review'), push: { v: 1, space: 'meet:m3', e: 1 } } });
    expect(fake.calls[0]).toBe('ensure meet:m3');
    expect(fake.calls.some((call) => call.startsWith('push meet:m3 Board pay review | '))).toBe(true);
    // The device sealed it, so it shows without opening.
    expect(meeting).toMatchObject({ id: 'm3', title: 'Board pay review', e2e: true });
  });

  it('a Meet now meeting gets its sealed title without an invite push', async () => {
    fake.spaces.set('meet:m3', { e2e: false, ready: true });
    server.route('POST', '/api/meet', () => ({ ...ROW, id: 'm3', slug: 'k7qx2m9pza', title: '', title_pending: true, e2e_ready: true }));
    server.route('PATCH', '/api/meet/m3', ({ body }) => ({ ...ROW, id: 'm3', title: (body as { title: string }).title, e2e: true }));
    await saveNew({ title: 'Quick sync', visibility: 'private', participants: [] }, null, 'ana');
    expect(server.writes()[1]?.body).toEqual({ title: sealedOf('Quick sync') });
  });

  it('sends the plain title when the space turns out not ready', async () => {
    fake.people['bo'] = 'on';
    server.route('POST', '/api/meet', () => ({ ...ROW, id: 'm3', slug: 'k7qx2m9pza', title: '', title_pending: true, e2e_ready: false }));
    server.route('PATCH', '/api/meet/m3', () => ({ ...ROW, id: 'm3', title: 'Board pay review' }));
    await saveNew({ title: 'Board pay review', visibility: 'private', participants: ['bo'] }, null, 'ana');
    expect(server.writes()[1]).toMatchObject({ method: 'PATCH', body: { title: 'Board pay review' } });
    expect(server.writes()[1]?.body).not.toHaveProperty('push');
  });

  it('makes it as always when someone invited has no encryption, the meeting is open to all, or the flag is off', async () => {
    server.route('POST', '/api/meet', () => ({ ...ROW, id: 'm3', slug: 'board-pay-review', title: 'Board pay review' }));
    fake.people['bo'] = 'off';
    await saveNew({ title: 'Board pay review', visibility: 'private', participants: ['bo'] }, null, 'ana');
    fake.people['bo'] = 'on';
    await saveNew({ title: 'Board pay review', visibility: 'public', participants: ['bo'] }, null, 'ana');
    me.flags = {};
    await saveNew({ title: 'Board pay review', visibility: 'private', participants: ['bo'] }, null, 'ana');
    expect(server.writes().map((write) => write.body)).toEqual([
      { title: 'Board pay review', visibility: 'private', participants: ['bo'] },
      { title: 'Board pay review', visibility: 'public', participants: ['bo'] },
      { title: 'Board pay review', visibility: 'private', participants: ['bo'] },
    ]);
    expect(fake.calls.filter((call) => call.startsWith('seal'))).toEqual([]);
  });

  it('makes it as always when this device holds no keys', async () => {
    fake.state = signal('needs-approval');
    server.route('POST', '/api/meet', () => ({ ...ROW, id: 'm3', slug: 'x', title: 'Board pay review' }));
    await saveNew({ title: 'Board pay review', visibility: 'private', participants: [] }, null, 'ana');
    expect(server.writes()[0]?.body).toEqual({ title: 'Board pay review', visibility: 'private', participants: [] });
  });
});

describe('editing and sealing later', () => {
  it('seals a new title for an end-to-end meeting', async () => {
    fake.spaces.set('meet:m1', { e2e: true, ready: true });
    server.route('GET', '/api/meet/m1', () => ({ ...ROW, id: 'm1', slug: 'k7', title: sealedOf('Old'), e2e: true, participants: ['bo'] }));
    server.route('PATCH', '/api/meet/m1', ({ body }) => ({ ...ROW, id: 'm1', title: (body as { title: string }).title, e2e: true }));
    const existing = await getMeeting('m1');
    const saved = await saveEdit(existing, { title: 'New title' });
    expect(server.writes()).toEqual([{ method: 'PATCH', path: '/api/meet/m1', body: { title: sealedOf('New title') } }]);
    expect(saved.title).toBe('New title');
  });

  it('keeps an edit plain while the space is not end to end', async () => {
    server.route('GET', '/api/meet/m1', () => ({ ...ROW, id: 'm1', slug: 'team', title: 'Old', participants: ['bo'] }));
    server.route('PATCH', '/api/meet/m1', () => ({ ...ROW, id: 'm1', title: 'New title' }));
    await saveEdit(await getMeeting('m1'), { title: 'New title' });
    expect(server.writes()[0]?.body).toEqual({ title: 'New title' });
  });

  it('the organiser seals a plain title once its space is end to end, keeping the old title as base', async () => {
    fake.spaces.set('meet:m1', { e2e: true, ready: true });
    server.route('GET', '/api/meet/m1', () => ({ ...ROW, id: 'm1', slug: 'team', title: 'Team sync', participants: ['bo'] }));
    server.route('POST', '/api/meet/e2ee/seal', () => ({ sealed: ['m1'], stale: [], skipped: [] }));
    const meeting = await getMeeting('m1');
    expect(await sealIfDue(meeting, 'bo')).toBe(false); // not the organiser
    expect(await sealIfDue(meeting, 'ana')).toBe(true);
    expect(await sealIfDue(meeting, 'ana')).toBe(false); // once a tab
    expect(server.writes()).toEqual([{ method: 'POST', path: '/api/meet/e2ee/seal', body: { items: [{ id: 'm1', title: sealedOf('Team sync'), base: 'Team sync' }] } }]);
  });
});

describe('the started push', () => {
  it('goes with the join for an end-to-end meeting only', async () => {
    fake.spaces.set('meet:m1', { e2e: true, ready: true });
    server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'aird-meet-m1' }));
    const push = await startedPush({ id: 'm1', e2e: true, joinPath: '/meet/k7' }, 'Board pay review', 'ana');
    await meetingSession('m1', push);
    expect(await startedPush({ id: 'm1', e2e: false }, 'Retro', 'ana')).toBeUndefined();
    me.flags = {};
    expect(await startedPush({ id: 'm1', e2e: true }, 'Board pay review', 'ana')).toBeUndefined();
    expect(server.writes()[0]?.body).toMatchObject({ push: { v: 1, space: 'meet:m1', e: 1 } });
  });
});
