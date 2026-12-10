// Sizes, icons and paths for files, wherever they show.
import { describe, expect, it } from 'vitest';
import { encodePath, fileIcon, formatSize, joinPath, parentPath } from '@lib/files';

describe('files', () => {
  it('writes sizes for people', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(25 * 1024 * 1024)).toBe('25 MB');
    expect(formatSize(3 * 1024 ** 4)).toBe('3.0 TB');
  });

  it('picks an icon by type, or by the name when the type says nothing', () => {
    expect(fileIcon('image/png', 'a.png')).toBe('image');
    expect(fileIcon('application/octet-stream', 'report.PDF')).toBe('file-text');
    expect(fileIcon('text/calendar', 'invite.ics')).toBe('calendar');
    expect(fileIcon('application/octet-stream', 'thing.bin')).toBe('file');
    expect(fileIcon('', 'holiday.MOV')).toBe('film');
    expect(fileIcon('', 'song.flac')).toBe('music');
    expect(fileIcon('', 'backup.tar.gz')).toBe('file-archive');
    expect(fileIcon('', 'budget.xlsx')).toBe('file-spreadsheet');
    expect(fileIcon('', 'talk.pptx')).toBe('presentation');
    expect(fileIcon('', 'README')).toBe('file');
  });

  it('joins, splits and escapes paths in Files', () => {
    expect(joinPath('', 'a.txt')).toBe('a.txt');
    expect(joinPath('Work/Q1', 'a.txt')).toBe('Work/Q1/a.txt');
    expect(parentPath('Work/Q1/a.txt')).toBe('Work/Q1');
    expect(parentPath('a.txt')).toBe('');
    expect(encodePath('Work/Q1 notes/a#1.txt')).toBe('Work/Q1%20notes/a%231.txt');
    expect(encodePath('')).toBe('');
  });
});
