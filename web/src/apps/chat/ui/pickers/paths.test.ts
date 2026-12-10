import { describe, expect, it } from 'vitest';
import {
  commonPrefix,
  formatRelPath,
  joinRel,
  matchFiles,
  normalizeRel,
  parsePathInput,
  restyleCompleted,
  sameBrowseValue,
  trimBrowsePath,
} from './paths';

describe('path rules (as the old chat page)', () => {
  it('trims and normalises relative paths', () => {
    expect(trimBrowsePath('  \\docs\\a\\ ')).toBe('docs/a');
    expect(normalizeRel('/a/./b/../c/')).toBe('a/c');
    expect(normalizeRel('../../x')).toBe('x');
    expect(normalizeRel('')).toBe('');
  });

  it('joins folders and names', () => {
    expect(joinRel('', 'a.txt')).toBe('a.txt');
    expect(joinRel('docs/', '/a.txt')).toBe('docs/a.txt');
    expect(joinRel('docs', '')).toBe('docs');
  });

  it('splits typed text into folder and partial name', () => {
    expect(parsePathInput('~/docs/rep')).toEqual({ dir: 'docs', prefix: 'rep' });
    expect(parsePathInput('/docs/')).toEqual({ dir: 'docs', prefix: '' });
    expect(parsePathInput('C:\\x\\y')).toEqual({ dir: 'C:/x', prefix: 'y' });
    expect(parsePathInput('')).toEqual({ dir: '', prefix: '' });
  });

  it('formats "/dir/name" with a slash after folders', () => {
    expect(formatRelPath('docs', 'a.txt', false)).toBe('/docs/a.txt');
    expect(formatRelPath('docs', 'sub', true)).toBe('/docs/sub/');
    expect(formatRelPath('', '', true)).toBe('/');
  });

  it('compares typed paths loosely, but keeps a trailing slash meaningful', () => {
    expect(sameBrowseValue('./docs/a', '/docs/a')).toBe(true);
    expect(sameBrowseValue('docs/', 'docs')).toBe(false);
  });

  it('keeps the style the person typed', () => {
    expect(restyleCompleted('./do', '/docs/')).toBe('./docs/');
    expect(restyleCompleted('/do', '/docs/')).toBe('/docs/');
    expect(restyleCompleted('do', '/docs/')).toBe('docs/');
    expect(restyleCompleted('~/do', '/docs/')).toBe('docs/');
  });

  it('finds the common start ignoring case, and matches by prefix A to Z', () => {
    expect(commonPrefix(['Report.pdf', 'report-2.pdf'])).toBe('Report');
    expect(commonPrefix([])).toBe('');
    const files = [
      { name: 'b.txt', is_dir: false },
      { name: 'Apple', is_dir: true },
      { name: 'apricot.md', is_dir: false },
    ];
    expect(matchFiles(files, 'ap').map((f) => f.name)).toEqual(['Apple', 'apricot.md']);
    expect(matchFiles(files, '').map((f) => f.name)).toEqual(['Apple', 'apricot.md', 'b.txt']);
  });
});
