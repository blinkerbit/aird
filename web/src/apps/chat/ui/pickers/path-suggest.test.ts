import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatApi } from '../../data/api';
import { clearPathCache, completePath, looksLikePath, pathWordAt, SUGGEST_LIMIT, suggestPaths } from './path-suggest';

const TREE: Record<string, { name: string; is_dir: boolean }[]> = {
  '': [
    { name: 'docs', is_dir: true },
    { name: 'downloads', is_dir: true },
    { name: 'notes.txt', is_dir: false },
    { name: '.env', is_dir: false },
  ],
  docs: [
    { name: 'reports', is_dir: true },
    { name: 'report.pdf', is_dir: false },
    { name: 'summary.md', is_dir: false },
  ],
  downloads: [],
};

function mockFolders(tree: Record<string, { name: string; is_dir: boolean }[]> = TREE) {
  return vi.spyOn(chatApi, 'listFolder').mockImplementation((rel: string) => {
    const files = tree[rel];
    if (!files) return Promise.reject(Object.assign(new Error('Not found'), { status: 404 }));
    return Promise.resolve({ files });
  });
}

beforeEach(() => clearPathCache());
afterEach(() => vi.restoreAllMocks());

describe('looksLikePath', () => {
  it.each(['docs/', './a', '../x', '.env', 'a\\b', '~/docs', '/'])('accepts %s', (word) => {
    expect(looksLikePath(word)).toBe(true);
  });
  it.each(['hello', '@bob/x', 'https://x.com/a', 'mailto:a@b.c', '...', '..', ''])('rejects %s', (word) => {
    expect(looksLikePath(word)).toBe(false);
  });
});

describe('pathWordAt', () => {
  it('finds the word before the caret', () => {
    expect(pathWordAt('see docs/re', 11)).toEqual({ word: 'docs/re', start: 4, end: 11 });
    expect(pathWordAt('line one\n./a', 12)).toEqual({ word: './a', start: 9, end: 12 });
    expect(pathWordAt('see docs/re and', 11)).toEqual({ word: 'docs/re', start: 4, end: 11 });
  });
  it('is null right after a space', () => {
    expect(pathWordAt('see ', 4)).toBeNull();
    expect(pathWordAt('', 0)).toBeNull();
  });
});

describe('suggestPaths', () => {
  it('lists matches A to Z with what to stage and what to insert', async () => {
    mockFolders();
    const hits = await suggestPaths('./docs/rep');
    expect(hits).toEqual([
      { name: 'report.pdf', isDir: false, rel: 'docs/report.pdf', insert: './docs/report.pdf' },
      { name: 'reports', isDir: true, rel: 'docs/reports', insert: './docs/reports/' },
    ]);
    expect((await suggestPaths('~/docs/su'))[0]?.insert).toBe('docs/summary.md');
    expect((await suggestPaths('/do'))[0]?.insert).toBe('/docs/');
  });

  it('shows at most 24', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `f${String(i).padStart(2, '0')}.txt`, is_dir: false }));
    mockFolders({ '': many });
    expect(await suggestPaths('./f')).toHaveLength(SUGGEST_LIMIT);
  });

  it('keeps a folder listing for 8 seconds', async () => {
    const list = mockFolders();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    await suggestPaths('docs/a');
    await suggestPaths('docs/b');
    expect(list).toHaveBeenCalledTimes(1);
    now.mockReturnValue(9_500);
    await suggestPaths('docs/c');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('treats a missing folder as empty but passes other failures on', async () => {
    mockFolders();
    expect(await suggestPaths('nope/x')).toEqual([]);
    vi.spyOn(chatApi, 'listFolder').mockRejectedValue(Object.assign(new Error('offline'), { code: 'offline' }));
    clearPathCache();
    await expect(suggestPaths('docs/x')).rejects.toThrow('offline');
  });
});

describe('completePath', () => {
  beforeEach(() => {
    mockFolders();
  });

  it('completes a single match: a folder gains its slash, a file its full name', async () => {
    expect(await completePath('./docs/reports', 1)).toEqual({
      text: './docs/reports/',
      hit: { name: 'reports', isDir: true, rel: 'docs/reports', insert: './docs/reports/' },
    });
    const file = await completePath('docs/sum', 1);
    expect(file.text).toBe('docs/summary.md');
    expect(file.hit?.rel).toBe('docs/summary.md');
  });

  it('grows the word to what the matches share', async () => {
    expect(await completePath('docs/rep', 1)).toEqual({ text: 'docs/report', hit: null });
  });

  it('then steps through the matches with Tab and back with Shift+Tab', async () => {
    const first = await completePath('do', 1);
    expect(first.text).toBe('docs/');
    expect(first.hit?.name).toBe('docs');
    const second = await completePath(first.text, 1);
    expect(second.text).toBe('downloads/');
    expect((await completePath(second.text, 1)).text).toBe('docs/');
    expect((await completePath('docs/', -1)).text).toBe('downloads/');
  });

  it('steps from the first match when the word is already as long as the matches share', async () => {
    const step = await completePath('docs/report', 1);
    expect(step).toEqual({
      text: 'docs/report.pdf',
      hit: { name: 'report.pdf', isDir: false, rel: 'docs/report.pdf', insert: 'docs/report.pdf' },
    });
    expect((await completePath(step.text, 1)).text).toBe('docs/reports/');
    expect((await completePath('docs/report', -1)).text).toBe('docs/reports/');
  });

  it('starts over when the word was changed by hand, and leaves it alone without matches', async () => {
    await completePath('do', 1);
    expect((await completePath('docs/s', 1)).text).toBe('docs/summary.md');
    expect(await completePath('docs/zzz', 1)).toEqual({ text: 'docs/zzz', hit: null });
    expect(await completePath('do', 0)).toEqual({ text: 'do', hit: null });
  });
});
