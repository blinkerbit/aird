// The rules behind the list: order, type filters, free names, what an upload
// does about names already taken, and how the server's rows are read.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { applyClashChoice, clashesIn } from '../uploads';
import { categoryOf, filterFromQuery, filterToQuery, isEditable, parseExtensions, passes, previewOf } from './kinds';
import { folderState, loadFolder, resetFoldersForTests } from './folders';
import { freeName } from './ops';
import { changeable, isMountRoot } from './refs';
import { nextSort, parseSort, sortEntries, sortSetting } from './sort';
import { cleanPath, toFolder, type FileEntry } from './types';

function entry(name: string, more: Partial<FileEntry> = {}): FileEntry {
  return { path: name, name, isDir: false, size: 0, childCount: null, modified: 0, shared: false, tags: [], ...more };
}

const names = (entries: readonly FileEntry[]): string[] => entries.map((item) => item.name);

describe('sorting', () => {
  const list = [entry('file 10.txt', { size: 5, modified: 3 }), entry('File 2.txt', { size: 50, modified: 1 }), entry('zeta', { isDir: true, childCount: 1 }), entry('alpha', { isDir: true, childCount: 9 }), entry('b.pdf', { size: 7, modified: 2 })];

  it('puts folders first, then names in number order whatever the case', () => {
    expect(names(sortEntries(list, { key: 'name', descending: false }))).toEqual(['alpha', 'zeta', 'b.pdf', 'File 2.txt', 'file 10.txt']);
    expect(names(sortEntries(list, { key: 'name', descending: true }))).toEqual(['zeta', 'alpha', 'file 10.txt', 'File 2.txt', 'b.pdf']);
  });

  it('sorts by date, size and kind, folders still first', () => {
    expect(names(sortEntries(list, { key: 'modified', descending: true }))).toEqual(['alpha', 'zeta', 'file 10.txt', 'b.pdf', 'File 2.txt']);
    expect(names(sortEntries(list, { key: 'size', descending: true })).slice(2)).toEqual(['File 2.txt', 'b.pdf', 'file 10.txt']);
    expect(names(sortEntries(list, { key: 'kind', descending: false })).slice(2)).toEqual(['b.pdf', 'File 2.txt', 'file 10.txt']);
  });

  it('keeps the choice as a setting, and turns it around on a second click', () => {
    expect(parseSort('-modified')).toEqual({ key: 'modified', descending: true });
    expect(parseSort('nonsense')).toEqual({ key: 'name', descending: false });
    expect(sortSetting({ key: 'size', descending: true })).toBe('-size');
    expect(nextSort({ key: 'name', descending: false }, 'name')).toEqual({ key: 'name', descending: true });
    expect(nextSort({ key: 'name', descending: false }, 'modified')).toEqual({ key: 'modified', descending: true });
  });
});

describe('type filters', () => {
  it('reads and writes the URL the old page used (?type=images&ext=.md)', () => {
    const filter = filterFromQuery('images,bogus,images', '.MD, txt ..x');
    expect(filter).toEqual({ categories: ['images'], extensions: ['md', 'txt'] });
    expect(filterToQuery(filter)).toEqual({ type: 'images', ext: '.md,.txt' });
    expect(filterToQuery({ categories: [], extensions: [] })).toEqual({});
  });

  it('lets folders through and matches files by kind or extension', () => {
    const filter = { categories: ['images' as const], extensions: ['md'] };
    expect(passes(filter, { isDir: true, name: 'x.zip' })).toBe(true);
    expect(passes(filter, { isDir: false, name: 'IMG_1.HEIC' })).toBe(true);
    expect(passes(filter, { isDir: false, name: 'notes.md' })).toBe(true);
    expect(passes(filter, { isDir: false, name: 'a.zip' })).toBe(false);
    expect(parseExtensions('pdf, .DOCX docx')).toEqual(['pdf', 'docx']);
  });

  it('knows each kind of file', () => {
    expect(categoryOf('a.mkv')).toBe('videos');
    expect(previewOf('scan.pdf')).toBe('pdf');
    expect(previewOf('song.m4a')).toBe('audio');
    expect(previewOf('server.log')).toBe('text');
    expect(previewOf('archive.7z')).toBe('none');
    expect(isEditable('config.yaml')).toBe(true);
    expect(isEditable('photo.jpg')).toBe(false);
  });
});

describe('free names', () => {
  it('numbers a copy before its extension, counting on from a number already there', () => {
    expect(freeName('a.txt', new Set())).toBe('a.txt');
    expect(freeName('a.txt', new Set(['a.txt']))).toBe('a (2).txt');
    expect(freeName('a.txt', new Set(['a.txt', 'a (2).txt']))).toBe('a (3).txt');
    expect(freeName('a (2).txt', new Set(['a (2).txt']))).toBe('a (3).txt');
    expect(freeName('.env', new Set(['.env']))).toBe('.env (2)');
    expect(freeName('Photos', new Set(['Photos']))).toBe('Photos (2)');
  });
});

describe('upload names already taken', () => {
  const file = new File(['x'], 'x');
  const uploads = [
    { file, path: 'a.txt' },
    { file, path: 'b.txt' },
    { file, path: 'Trip/day1.jpg' },
    { file, path: 'Trip/day2.jpg' },
  ];
  const taken = new Set(['a.txt', 'Trip']);

  it('lists loose files and dropped folders by their top name', () => {
    expect(clashesIn(uploads, taken)).toEqual(['a.txt', 'Trip']);
  });

  it('skips them', () => {
    expect(applyClashChoice(uploads, taken, 'skip').map((upload) => upload.path)).toEqual(['b.txt']);
  });

  it('keeps both: a new name for a file, and one new name for a whole dropped folder', () => {
    expect(applyClashChoice(uploads, taken, 'keep-both').map((upload) => upload.path)).toEqual(['a (2).txt', 'b.txt', 'Trip (2)/day1.jpg', 'Trip (2)/day2.jpg']);
  });

  it('replaces files and merges a dropped folder into the one there', () => {
    expect(applyClashChoice(uploads, taken, 'replace').map((upload) => upload.path)).toEqual(['a.txt', 'b.txt', 'Trip/day1.jpg', 'Trip/day2.jpg']);
  });
});

describe('server rows', () => {
  it('reads a listing, keeping mounts and refusing odd names', () => {
    const folder = toFolder('Work', {
      files: [
        { name: 'a.txt', is_dir: false, size_bytes: 12, modified_timestamp: 1700000000, tags: ['red', '', 3], is_shared: true },
        { name: 'Media', is_dir: true, child_count: 4, is_mount: true, writable: false },
        { name: 'bad/name', is_dir: false },
        'junk',
      ],
      tag_colors: { red: '#ff0000', odd: 3 },
      can_tag: true,
    });
    expect(folder.entries).toEqual([
      { path: 'Work/a.txt', name: 'a.txt', isDir: false, size: 12, childCount: null, modified: 1700000000000, shared: true, tags: ['red'] },
      { path: 'Work/Media', name: 'Media', isDir: true, size: 0, childCount: 4, modified: 0, shared: false, tags: [], mount: true, writable: false },
    ]);
    expect(folder.tagColors).toEqual({ red: '#ff0000' });
    expect(folder.canTag).toBe(true);
  });

  it('never lets a mount folder itself be renamed, moved or deleted', () => {
    const mount = entry('Media', { isDir: true, mount: true, writable: true });
    expect(isMountRoot(mount)).toBe(true);
    expect(changeable(mount)).toBe(false);
    expect(changeable(entry('notes.txt'))).toBe(true);
  });

  it('cleans route paths', () => {
    expect(cleanPath('/a//b/./../c/')).toBe('a/b/c');
    expect(cleanPath(undefined)).toBe('');
  });
});

describe('reading folders', () => {
  afterEach(() => {
    stopEngine();
    resetFoldersForTests();
  });

  it('reads again when asked to while a read that may predate the change is on its way', async () => {
    const { server } = startTestEngine();
    let calls = 0;
    const first: { reply?: (body: unknown) => void } = {};
    server.route('GET', '/api/files/', () => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => (first.reply = resolve));
      return { files: [{ name: 'tagged.txt', is_dir: false, size_bytes: 1, modified_timestamp: 1, tags: ['plan'] }], tag_colors: {} };
    });
    const reading = loadFolder('');
    // Something changed meanwhile; both forced reads share one more read.
    const forced = [loadFolder('', true), loadFolder('', true)];
    await vi.waitFor(() => expect(calls).toBe(1));
    first.reply?.({ files: [], tag_colors: {} });
    await Promise.all([reading, ...forced]);
    expect(calls).toBe(2);
    expect(folderState('').value.folder?.entries.map((entry) => `${entry.name} ${entry.tags.join(',')}`)).toEqual(['tagged.txt plan']);
  });
});
