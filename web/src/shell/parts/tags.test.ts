// The shell's tag field with end-to-end names: sealed names are opened on the
// device and matched by what they say, a new tag is made with its name sealed
// in the person's own space, and never as a readable duplicate. With the e2ee
// flag off nothing changes (and lib/e2ee isn't used).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { forgetE2EE } from '@kit/e2ee/lib';
import { me } from '../state';
import { ensureTag, myTags, TagError } from './tags';

const SEALED_1 = `e2e1.1.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const SEALED_2 = `e2e1.1.${'C'.repeat(16)}.${'D'.repeat(40)}`;
const SEALED_3 = `e2e1.1.${'E'.repeat(16)}.${'F'.repeat(40)}`;

const fake = vi.hoisted(() => ({
  /** Uses of lib/e2ee (its state or a space); vitest keeps the module once loaded, so count uses. */
  uses: 0,
  state: 'on',
  opened: new Map<string, string>(),
  sealed: [] as string[],
  ensured: true,
}));

vi.mock('@lib/e2ee', async () => {
  const { signal } = await import('@preact/signals');
  return {
    e2ee: {
      state: {
        get value() {
          fake.uses += 1;
          return fake.state;
        },
      },
      me: signal(null),
      deviceId: signal('dev'),
    },
    space: (id: string) => ({
      id: ((fake.uses += 1), id),
      ensure: () => Promise.resolve(fake.ensured),
      open: (field: string, sealed: string) => {
        const text = fake.opened.get(`${id}|${field}|${sealed}`);
        return text === undefined ? Promise.reject(new Error('no_key')) : Promise.resolve(text);
      },
      seal: (field: string, text: string) => {
        fake.sealed.push(`${id}|${field}|${text}`);
        return Promise.resolve(`e2e1.1.${'S'.repeat(16)}.${'T'.repeat(30)}${fake.sealed.length}`);
      },
    }),
  };
});

function signIn(flags: Record<string, boolean>) {
  me.value = { user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: {}, flags } as unknown as Me;
}

function serve(tags: readonly Record<string, unknown>[]) {
  const { server } = startTestEngine();
  const calls: { method: string; path: string; body: unknown }[] = [];
  server.route('GET', '/api/user-tags', () => ({ tags }));
  server.route('POST', '/api/user-tags', ({ body }) => {
    calls.push({ method: 'POST', path: '/api/user-tags', body });
    return { id: 50, name: (body as { name: string }).name };
  });
  server.route('POST', '/api/next/tags', ({ body }) => {
    calls.push({ method: 'POST', path: '/api/next/tags', body });
    return { id: 77, name: (body as { name: string }).name, nameSpace: 'self:ana' };
  });
  server.route('PATCH', '/api/next/tags/77', ({ body }) => {
    calls.push({ method: 'PATCH', path: '/api/next/tags/77', body });
    return { id: 77 };
  });
  return { server, calls };
}

beforeEach(() => {
  forgetE2EE();
  fake.uses = 0;
  fake.state = 'on';
  fake.opened.clear();
  fake.sealed.length = 0;
  fake.ensured = true;
});

afterEach(() => {
  stopEngine();
  me.value = null;
});

describe('tags with the e2ee flag on', () => {
  it('opens sealed names, also those sealed before they had an id, and marks the rest locked', async () => {
    signIn({ e2ee: true });
    fake.opened.set(`self:ana|tag:1:name|${SEALED_1}`, 'Taxes');
    fake.opened.set(`self:ana|tag:name|${SEALED_2}`, 'Clients');
    serve([
      { id: 1, name: SEALED_1, nameSpace: 'self:ana', nameField: 'tag:1:name' },
      { id: 2, name: SEALED_2, nameSpace: 'self:ana' },
      { id: 3, name: SEALED_3, nameSpace: 'tag:3' },
      { id: 4, name: 'Plain' },
    ]);
    expect(await myTags()).toEqual([
      { id: 1, name: 'Taxes' },
      { id: 2, name: 'Clients' },
      { id: 3, name: '🔒 Tag', locked: true },
      { id: 4, name: 'Plain' },
    ]);
  });

  it('finds a sealed tag by what its name says, making nothing', async () => {
    signIn({ e2ee: true });
    fake.opened.set(`self:ana|tag:1:name|${SEALED_1}`, 'Taxes');
    const { calls } = serve([{ id: 1, name: SEALED_1, nameSpace: 'self:ana', nameField: 'tag:1:name' }]);
    expect(await ensureTag('taxes')).toEqual({ id: 1, name: 'Taxes' });
    expect(calls).toEqual([]);
  });

  it('makes a new tag with its name sealed in the own space, then seals it again with its id', async () => {
    signIn({ e2ee: true });
    const { calls } = serve([{ id: 4, name: 'Plain' }]);
    expect(await ensureTag('Receipts')).toEqual({ id: 77, name: 'Receipts' });
    expect(fake.sealed).toEqual(['self:ana|tag:name|Receipts', 'self:ana|tag:77:name|Receipts']);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['POST /api/next/tags', 'PATCH /api/next/tags/77']);
    const made = calls[0]!.body as { name: string; nameSpace: string };
    expect(made.nameSpace).toBe('self:ana');
    expect(made.name.startsWith('e2e1.')).toBe(true);
    expect(JSON.stringify(calls)).not.toContain('Receipts');
  });

  it("makes no tag while some names can't be opened here (it could be a duplicate)", async () => {
    signIn({ e2ee: true });
    const { calls } = serve([{ id: 3, name: SEALED_3, nameSpace: 'tag:3' }]);
    await expect(ensureTag('Receipts')).rejects.toBeInstanceOf(TagError);
    expect(calls).toEqual([]);
  });

  it("makes it as before when this device can't seal, and a refusal is a TagError", async () => {
    signIn({ e2ee: true });
    fake.state = 'locked';
    const { server, calls } = serve([{ id: 4, name: 'Plain' }]);
    expect(await ensureTag('Receipts')).toEqual({ id: 50, name: 'Receipts' });
    expect(calls.map((call) => call.path)).toEqual(['/api/user-tags']);
    server.route('POST', '/api/user-tags', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      throw new Response(JSON.stringify({ error: 'plain_rejected', fields: ['name'] }), { status: 422, headers: { 'Content-Type': 'application/json' } });
    });
    await expect(ensureTag('Other')).rejects.toBeInstanceOf(TagError);
  });
});

describe('tags with the e2ee flag off', () => {
  it('are as before, without using lib/e2ee', async () => {
    signIn({});
    const { calls } = serve([{ id: 4, name: 'Plain' }]);
    expect(await myTags()).toEqual([{ id: 4, name: 'Plain' }]);
    expect(await ensureTag('Receipts')).toEqual({ id: 50, name: 'Receipts' });
    expect(calls.map((call) => call.path)).toEqual(['/api/user-tags']);
    expect(fake.uses).toBe(0);
  });
});
