// "Let people here see it?" for a place that is end to end: the kit seals the
// copy to the place's key ({e2e, files?} under share:<kind>:<name>) and its
// copied attachments under the place's file key; a plain copy refused with
// 422 plain_rejected is sealed and sent once more; a plain place, a file's
// share, or a page without lib/e2ee (the flag off) send it as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefPlace, RefToken } from '@contracts/refs';
import { configureRefs, type RefsHttp } from '@lib/refs/config';
import { forgetE2EE, loadE2EE } from '../e2ee/lib';
import { placeSpace, shareForPlace } from './share-e2ee';

const fake = vi.hoisted(() => ({
  state: 'on',
  e2e: new Set<string>(),
  sealed: [] as string[],
  fileKeys: [] as string[],
  refreshes: [] as string[],
}));

vi.mock('@lib/e2ee', async () => {
  const { signal } = await import('@preact/signals');
  const handles = new Map<string, unknown>();
  return {
    e2ee: {
      state: {
        get value() {
          return fake.state;
        },
      },
      me: signal(null),
      deviceId: signal('dev'),
    },
    space: (id: string) => {
      if (!handles.has(id)) {
        const status = signal({ e2e: false, ready: true, waiting: [], epoch: 0 });
        handles.set(id, {
          id,
          status,
          refresh: () => {
            fake.refreshes.push(id);
            status.value = { ...status.value, e2e: fake.e2e.has(id), epoch: fake.e2e.has(id) ? 3 : 0 };
            return Promise.resolve();
          },
          sealJSON: (field: string, value: unknown) => {
            fake.sealed.push(`${id}|${field}|${JSON.stringify(value)}`);
            return Promise.resolve(`e2e1.3.${'A'.repeat(16)}.${'B'.repeat(30)}`);
          },
          fileKey: (epoch: number) => {
            fake.fileKeys.push(`${id}|${epoch}`);
            return Promise.resolve({ key: id });
          },
        });
      }
      return handles.get(id);
    },
    encryptFile: (blob: Blob, key: { key: string }) => ({
      size: blob.size + 4,
      slice: async () => new Uint8Array([...new TextEncoder().encode(`[${key.key}]`), ...new Uint8Array(await blob.arrayBuffer())]),
    }),
  };
});

const MAIL: RefToken = { kind: 'mail', name: 'abc' };
const SNAPSHOT = { subject: 'Plan', attachments: [{ name: 'a.txt', size: 5 }] };
const FILES = [{ index: 0, data: btoa('hello') }];

function place(kind: string, id: string, extra: Partial<RefPlace> = {}): RefPlace {
  return { kind, id, people: () => ['ben'], ...extra };
}

function serve(refuse = new Set<string>()) {
  const posts: Record<string, unknown>[] = [];
  const http: RefsHttp = {
    get: () => Promise.reject(new Error('not used')),
    del: () => Promise.resolve(undefined as never),
    post: <T>(url: string, json?: unknown) => {
      const body = json as Record<string, unknown>;
      posts.push(body);
      const at = body['place'] as { kind: string; id: string };
      const isSealed = typeof (body['snapshot'] as { e2e?: unknown } | null)?.e2e === 'string';
      if (refuse.has(`${at.kind}:${at.id}`) && !isSealed) {
        return Promise.reject(Object.assign(new Error('plain_rejected'), { status: 422, reason: 'plain_rejected' }));
      }
      expect(url).toBe('/api/refs/shares');
      return Promise.resolve({ id: `s${posts.length}` } as T);
    },
  };
  configureRefs({ http, user: 'ana' });
  return posts;
}

beforeEach(() => {
  forgetE2EE();
  fake.state = 'on';
  fake.e2e.clear();
  fake.sealed.length = 0;
  fake.fileKeys.length = 0;
  fake.refreshes.length = 0;
});

afterEach(() => {
  configureRefs({ http: null, user: null });
});

describe('a copy shared with an end-to-end place', () => {
  it('is sealed to the place, its attachments encrypted under the place file key', async () => {
    await loadE2EE();
    fake.e2e.add('list:L1');
    const posts = serve();
    await shareForPlace(place('lists.item', 'i9', { space: 'list:L1' }), MAIL, SNAPSHOT, FILES);
    expect(posts).toHaveLength(1);
    expect(fake.sealed).toEqual([`list:L1|share:mail:abc|${JSON.stringify(SNAPSHOT)}`]);
    expect(fake.fileKeys).toEqual(['list:L1|3']);
    const body = posts[0]!;
    expect(body['place']).toEqual({ kind: 'lists.item', id: 'i9' });
    expect(body['snapshot']).toEqual({ e2e: expect.stringMatching(/^e2e1\.3\./) as unknown, files: [{ size: 5 }] });
    expect(atob((body['files'] as { data: string }[])[0]!.data)).toBe('[list:L1]hello');
    expect(JSON.stringify(body)).not.toContain('Plan');
  });

  it('works out the space of chats, lists, polls and meetings', () => {
    expect(placeSpace(place('chat.conversation', 'c1/m5'))).toBe('chat:c1');
    expect(placeSpace(place('lists.list', 'L1'))).toBe('list:L1');
    expect(placeSpace(place('polls.poll', 'p1'))).toBe('poll:p1');
    expect(placeSpace(place('meet.room', 'm1'))).toBe('meet:m1');
    expect(placeSpace(place('lists.item', 'i9'))).toBeNull();
    expect(placeSpace(place('mail.email', 'e1'))).toBeNull();
  });

  it('is sealed and sent again when the server refuses it plain (the place turned end to end)', async () => {
    await loadE2EE();
    const posts = serve(new Set(['polls.poll:p1']));
    await shareForPlace(place('polls.poll', 'p1'), { kind: 'event', name: 'ev1' }, { title: 'Dentist', start: '2026-12-21T09:00:00Z' });
    expect(posts).toHaveLength(2);
    expect(posts[1]!['snapshot']).toEqual({ e2e: expect.stringMatching(/^e2e1\./) as unknown, start: '2026-12-21T09:00:00Z' });
  });
});

describe('a copy shared as before', () => {
  it('for a plain place, a file, or a mail or event place', async () => {
    await loadE2EE();
    const posts = serve();
    await shareForPlace(place('polls.poll', 'p1'), MAIL, SNAPSHOT, FILES);
    fake.e2e.add('list:L1');
    await shareForPlace(place('lists.list', 'L1'), { kind: 'file', name: 'f1' }, { path: '/a.txt' });
    await shareForPlace(place('mail.email', 'e1'), MAIL, SNAPSHOT);
    expect(posts.map((body) => body['snapshot'])).toEqual([SNAPSHOT, { path: '/a.txt' }, SNAPSHOT]);
    expect(posts[0]!['files']).toEqual(FILES);
    expect(fake.sealed).toEqual([]);
    expect(fake.refreshes).toEqual(['poll:p1']);
  });

  it("without lib/e2ee on the page (the flag off): nothing is loaded or asked", async () => {
    const posts = serve();
    await shareForPlace(place('lists.list', 'L1'), MAIL, SNAPSHOT, FILES);
    expect(posts).toEqual([{ kind: 'mail', name: 'abc', place: { kind: 'lists.list', id: 'L1' }, snapshot: SNAPSHOT, files: FILES }]);
    expect(fake.refreshes).toEqual([]);
  });

  it('with lib/e2ee not configured (disabled), as before', async () => {
    await loadE2EE();
    fake.state = 'disabled';
    fake.e2e.add('list:L1');
    const posts = serve();
    await shareForPlace(place('lists.list', 'L1'), MAIL, SNAPSHOT);
    expect(posts[0]!['snapshot']).toEqual(SNAPSHOT);
    expect(fake.refreshes).toEqual([]);
  });

  it("a refusal for a place with no space isn't retried", async () => {
    await loadE2EE();
    serve(new Set(['mail.email:e1']));
    await expect(shareForPlace(place('mail.email', 'e1'), MAIL, SNAPSHOT)).rejects.toMatchObject({ status: 422 });
    expect(fake.sealed).toEqual([]);
  });
});
