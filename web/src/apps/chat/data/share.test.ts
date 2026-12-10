import { afterEach, describe, expect, it } from 'vitest';
import { readRaw, writeRaw } from '@lib/storage';
import { normalizeRel, takeShares } from './share';

describe('files shared into chat', () => {
  afterEach(() => {
    writeRaw('aird.chat.pendingAttachBatch', null, 'session');
    writeRaw('aird.chat.pendingAttach', null, 'session');
  });

  it('normalises paths as the old chat page did', () => {
    expect(normalizeRel('/a/./b/../c/')).toBe('a/c');
    expect(normalizeRel('a\\b')).toBe('a/b');
    expect(normalizeRel('../..')).toBe('');
  });

  it('takes a queued batch once (old sessionStorage name)', () => {
    writeRaw('aird.chat.pendingAttachBatch', JSON.stringify([{ path: '/docs/a.pdf' }, { path: 'pics/', isDir: true }]), 'session');
    expect(takeShares(new URLSearchParams())).toEqual([
      { path: 'docs/a.pdf', isDir: false },
      { path: 'pics', isDir: true },
    ]);
    expect(readRaw('aird.chat.pendingAttachBatch', 'session')).toBeNull();
    expect(takeShares(new URLSearchParams())).toEqual([]);
  });

  it('reads ?attach= and ?attachDir=1 from the link', () => {
    expect(takeShares(new URLSearchParams('attach=%2Fphotos&attachDir=1'))).toEqual([{ path: 'photos', isDir: true }]);
  });

  it('falls back to the single queued path', () => {
    writeRaw('aird.chat.pendingAttach', JSON.stringify({ path: 'notes.txt' }), 'session');
    expect(takeShares(new URLSearchParams())).toEqual([{ path: 'notes.txt', isDir: false }]);
    expect(readRaw('aird.chat.pendingAttach', 'session')).toBeNull();
  });
});
