// Meet's part of moving to end-to-end: the person's own plain titles, page by
// page, sealed where the space is ready and sent with the plain title as the
// If-Match; resumable from where it stopped; quiet when Meet isn't there.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { FakeServer, refusal } from '../test-server';
import migrate from './migrate';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));

const ready = vi.hoisted(() => new Set<string>());
vi.mock('@lib/e2ee', () => ({
  space: (id: string) => ({
    ensure: () => Promise.resolve(ready.has(id)),
    seal: (field: string, text: string) => Promise.resolve(sealedOf(id, text, field)),
  }),
}));

/** What the fake seals to. */
function sealedOf(id: string, text: string, field = 'title'): string {
  const ct = btoa([id, field, text].join('|')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `e2e1.1.AAAAAAAAAAAAAAAA.${ct}`;
}

let server: FakeServer;
const PAGES: Record<string, { items: { id: string; title: string }[]; next: string | null }> = {
  '': { items: [{ id: '1', title: 'Board pay review' }, { id: '2', title: 'Not ready yet' }], next: '2' },
  '2': { items: [{ id: '3', title: 'Hiring plan' }], next: null },
};

beforeEach(() => {
  server = new FakeServer();
  engine.http = server.http;
  ready.clear();
  server.route('GET', '/api/meet/e2ee/plain', ({ query }) => PAGES[query.get('after') ?? ''] ?? { items: [], next: null });
  server.route('POST', '/api/meet/e2ee/seal', ({ body }) => ({ sealed: (body as { items: { id: string }[] }).items.map((item) => item.id), stale: [], skipped: [] }));
});

function context(saved: Record<string, unknown> | null = null, signal = new AbortController().signal) {
  const progress = vi.fn((_done: number, _total: number | null, _note?: Record<string, unknown>) => Promise.resolve());
  return { ctx: { signal, saved, progress }, progress };
}

describe('the Meet migration', () => {
  it('seals the titles whose space is ready, a page at a time, with the plain title as base', async () => {
    ready.add('meet:1').add('meet:3');
    const { ctx, progress } = context();
    await migrate(ctx);
    expect(server.writes()).toEqual([
      { method: 'POST', path: '/api/meet/e2ee/seal', body: { items: [{ id: '1', title: sealedOf('meet:1', 'Board pay review'), base: 'Board pay review' }] } },
      { method: 'POST', path: '/api/meet/e2ee/seal', body: { items: [{ id: '3', title: sealedOf('meet:3', 'Hiring plan'), base: 'Hiring plan' }] } },
    ]);
    expect(progress.mock.calls).toEqual([
      [1, null, { after: '2', done: 1 }],
      [2, null, { after: '2', done: 2 }],
    ]);
  });

  it('starts again where it stopped', async () => {
    ready.add('meet:1').add('meet:3');
    const { ctx } = context({ after: '2', done: 1 });
    await migrate(ctx);
    expect(server.requests.filter((request) => request.method === 'GET').map((request) => request.query.get('after'))).toEqual(['2']);
    expect(server.writes()).toHaveLength(1);
  });

  it('sends nothing when no space is ready, and stops when aborted', async () => {
    const { ctx } = context();
    await migrate(ctx);
    expect(server.writes()).toEqual([]);
    const stop = new AbortController();
    stop.abort();
    const aborted = context(null, stop.signal);
    await migrate(aborted.ctx);
    expect(aborted.progress).not.toHaveBeenCalled();
  });

  it('waits and sends the same batch again after a 429', async () => {
    vi.useFakeTimers();
    try {
      ready.add('meet:1').add('meet:3');
      let tries = 0;
      server.route('POST', '/api/meet/e2ee/seal', ({ body }) => {
        tries += 1;
        if (tries === 1) throw refusal(429, 'rate_limited');
        return { sealed: (body as { items: { id: string }[] }).items.map((item) => item.id), stale: [] };
      });
      const { ctx, progress } = context({ after: '2', done: 1 });
      const run = migrate(ctx);
      await vi.runAllTimersAsync();
      await run;
      expect(server.writes().map((write) => write.body)).toEqual([
        { items: [{ id: '3', title: sealedOf('meet:3', 'Hiring plan'), base: 'Hiring plan' }] },
        { items: [{ id: '3', title: sealedOf('meet:3', 'Hiring plan'), base: 'Hiring plan' }] },
      ]);
      expect(progress).toHaveBeenCalledWith(2, null, { after: '2', done: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when Meet answers 404 (the flag is off on the server)', async () => {
    server.failNext({ status: 404, error: 'disabled' });
    const { ctx, progress } = context();
    await migrate(ctx);
    expect(progress).not.toHaveBeenCalled();
  });
});
