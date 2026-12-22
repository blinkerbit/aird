import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: { method: string; path: string; json?: unknown }[] = [];
let server: Record<string, { state: string; progress?: Record<string, unknown> | null }> = {};

vi.mock('./api', () => ({
  keysRequest: (method: string, path: string, json?: unknown) => {
    calls.push({ method, path, json });
    if (method === 'GET') return Promise.resolve({ migrations: server });
    return Promise.resolve({});
  },
}));

const { stateSignal } = await import('./account/session');
const { migrationStatus, registerMigrations, runMigrations, stopMigrations } = await import('./migrate');

beforeEach(() => {
  calls.length = 0;
  server = {};
  stateSignal.value = 'on';
});

afterEach(() => {
  stopMigrations();
  stateSignal.value = 'disabled';
});

describe('runMigrations', () => {
  it('runs each section not done yet, saving progress, and marks it done', async () => {
    server = { chat: { state: 'done' }, lists: { state: 'running', progress: { after: 'x', done: 50, total: 120 } } };
    const chat = vi.fn(() => Promise.resolve());
    const seen: unknown[] = [];
    const lists = vi.fn(async (ctx: { saved: unknown; progress: (d: number, t: number | null, n?: Record<string, unknown>) => Promise<void> }) => {
      seen.push(ctx.saved);
      await ctx.progress(100, 120, { after: 'y' });
      await ctx.progress(120, 120, { after: 'z' });
    });
    await runMigrations({ chat: () => Promise.resolve({ default: chat }), lists: () => Promise.resolve({ default: lists }) });
    expect(chat).not.toHaveBeenCalled();
    expect(seen).toEqual([{ after: 'x', done: 50, total: 120 }]);
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => c.path)).toEqual(Array(4).fill('/api/keys/migrations/lists'));
    expect(puts.at(-1)?.json).toEqual({ state: 'done', progress: { after: 'z', done: 120, total: 120 } });
    expect(migrationStatus.value).toMatchObject({ running: false, finished: true, failed: [] });
  });

  it('keeps going past a section that fails, and says which', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ok = vi.fn(() => Promise.resolve());
    await runMigrations({
      polls: () => Promise.resolve({ default: () => Promise.reject(new Error('boom')) }),
      tags: () => Promise.resolve({ default: ok }),
    });
    expect(ok).toHaveBeenCalledOnce();
    expect(migrationStatus.value).toMatchObject({ finished: false, failed: ['polls'] });
    expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/polls') && (c.json as { state: string }).state === 'done')).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('queues sections asked for during a run and runs them right after it', async () => {
    let release!: () => void;
    const order: string[] = [];
    const slow = vi.fn(async () => {
      order.push('lists start');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push('lists end');
    });
    const mail = vi.fn(() => {
      order.push('mail');
      return Promise.resolve();
    });
    const first = runMigrations({ lists: () => Promise.resolve({ default: slow }) });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    // An opt-in while lists is moving: the server already said mail is done, so it is asked for again.
    server = { mail: { state: 'done' } };
    const second = runMigrations({ mail: () => Promise.resolve({ default: mail }) }, { again: ['mail'] });
    const third = runMigrations({ mail: () => Promise.resolve({ default: mail }) });
    expect(third).toBe(second);
    expect(mail).not.toHaveBeenCalled();
    release();
    await first;
    await second;
    expect(order).toEqual(['lists start', 'lists end', 'mail']);
    expect(mail).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect(calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/mail')).at(-1)?.json).toEqual({ state: 'done', progress: null });
  });

  it('runs a section again from the start, without its saved progress', async () => {
    server = { tags: { state: 'done', progress: { after: 'q', done: 9, total: 9 } } };
    const seen: unknown[] = [];
    const tags = vi.fn((ctx: { saved: unknown }) => {
      seen.push(ctx.saved);
      return Promise.resolve();
    });
    await runMigrations({ tags: () => Promise.resolve({ default: tags }) });
    expect(tags).not.toHaveBeenCalled();
    await runMigrations({ tags: () => Promise.resolve({ default: tags }) }, { again: ['tags'] });
    expect(seen).toEqual([null]);
    expect(migrationStatus.value).toMatchObject({ finished: true, failed: [] });
  });

  it('drops what was queued when it is stopped (sign-out)', async () => {
    let release!: () => void;
    const slow = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const later = vi.fn(() => Promise.resolve());
    const first = runMigrations({ lists: () => Promise.resolve({ default: slow }) });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    const queuedRun = runMigrations({ polls: () => Promise.resolve({ default: later }) });
    stopMigrations();
    release();
    await first;
    await queuedRun;
    expect(later).not.toHaveBeenCalled();
    expect(migrationStatus.value).toMatchObject({ running: false, section: null });
  });

  it('does nothing unless this device is on', async () => {
    stateSignal.value = 'locked';
    const run = vi.fn(() => Promise.resolve());
    await runMigrations({ chat: () => Promise.resolve({ default: run }) });
    expect(run).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});

// Last: registered sections stay registered for the rest of this file.
describe('registerMigrations', () => {
  it('runs newly registered sections at once when on, and only once', async () => {
    const first = vi.fn(() => Promise.resolve());
    const load = () => Promise.resolve({ default: first });
    registerMigrations({ alpha: load });
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.path === '/api/keys/migrations/alpha')).toBe(true));
    server = { alpha: { state: 'done' } };
    registerMigrations({ alpha: load });
    await runMigrations();
    expect(first).toHaveBeenCalledOnce();
  });

  it('waits for the keys to open when registered early, then runs with everything else', async () => {
    stateSignal.value = 'disabled';
    const later = vi.fn(() => Promise.resolve());
    registerMigrations({ beta: () => Promise.resolve({ default: later }) });
    await Promise.resolve();
    expect(later).not.toHaveBeenCalled();
    stateSignal.value = 'on';
    server = { alpha: { state: 'done' } };
    await runMigrations();
    expect(later).toHaveBeenCalledOnce();
    expect(migrationStatus.value).toMatchObject({ running: false, finished: true });
  });
});
