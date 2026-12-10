import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import { attachFromFiles, splitPicked } from './FilesPicker';

const fake = vi.hoisted(() => ({ toasts: [] as { message: string; tone?: string }[] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    http: {
      post: (_url: string, body: { path: string }) => (body.path.includes('broken') ? Promise.reject(new Error('gone')) : Promise.resolve({ blobId: `b-${body.path}`, name: body.path, type: 'application/pdf', size: 1 })),
    },
  }),
}));
vi.mock('@kit/toast', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: (note: { message: string; tone?: string }) => {
    fake.toasts.push(note);
  },
}));

beforeEach(() => {
  fake.toasts.length = 0;
});

describe('files from Files', () => {
  it('attaches what fits and sends the rest, and anything over the large-file size, as links', () => {
    const files = [
      { path: 'a', name: 'a', size: 40 },
      { path: 'b', name: 'b', size: 70 },
      { path: 'c', name: 'c', size: 50 },
      { path: 'd', name: 'd', size: 500 },
    ];
    const split = splitPicked(files, 100, 400);
    expect(split.attach.map((file) => file.name)).toEqual(['a', 'c']);
    expect(split.link.map((file) => file.name)).toEqual(['b', 'd']);
  });

  it('names a file that failed to attach, and attaches the rest', async () => {
    const parts = await attachFromFiles('a1', [
      { path: 'one.pdf', name: 'one.pdf', size: 1 },
      { path: 'broken.pdf', name: 'broken.pdf', size: 1 },
    ]);
    expect(parts.map((part) => part.blobId)).toEqual(['b-one.pdf']);
    expect(fake.toasts).toEqual([{ message: t('mail.files.attachFailed', { list: 'broken.pdf' }), tone: 'error' }]);
  });
});
