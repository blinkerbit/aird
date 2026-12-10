// The text viewer's helpers: decoding, lines, find, old line-range links, the
// live tail's reconnect join, and the /stream path's double encoding.
import { describe, expect, it } from 'vitest';
import { decode, findMatches, highlight, lineRange, looksBinary, mergeBacklog, splitLines, streamPath } from './text';

const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;

describe('decode', () => {
  it('reads UTF-8 by default and drops its byte order mark', () => {
    expect(decode(bytes(0xef, 0xbb, 0xbf, 0x68, 0xc3, 0xa9))).toBe('hé');
    expect(decode(bytes(0x68, 0xc3, 0xa9))).toBe('hé');
  });

  it('uses the chosen encoding, unless a byte order mark says otherwise', () => {
    expect(decode(bytes(0x63, 0x61, 0x66, 0xe9), 'windows-1252')).toBe('café');
    expect(decode(bytes(0xff, 0xfe, 0x68, 0x00, 0x69, 0x00), 'windows-1252')).toBe('hi');
    expect(decode(bytes(0xfe, 0xff, 0x00, 0x68, 0x00, 0x69))).toBe('hi');
  });
});

describe('splitLines', () => {
  it('ends lines at \\n, \\r\\n and a lone \\r, without an empty last line', () => {
    expect(splitLines('a\nb\r\nc\rd')).toEqual(['a', 'b', 'c', 'd']);
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('\n')).toEqual(['']);
    expect(splitLines('')).toEqual([]);
  });
});

describe('looksBinary', () => {
  it('takes a NUL byte as binary, except in UTF-16 text', () => {
    expect(looksBinary(bytes(0x50, 0x4b, 0x03, 0x04, 0x00))).toBe(true);
    expect(looksBinary(bytes(0x68, 0x69, 0x0a))).toBe(false);
    expect(looksBinary(bytes(0xff, 0xfe, 0x68, 0x00))).toBe(false);
  });
});

describe('find', () => {
  it('finds every match, ignoring case, up to a limit', () => {
    const lines = ['Error here', 'nothing', 'error ERROR'];
    expect(findMatches(lines, 'error')).toEqual([
      { line: 0, start: 0, end: 5 },
      { line: 2, start: 0, end: 5 },
      { line: 2, start: 6, end: 11 },
    ]);
    expect(findMatches(lines, 'error', 2)).toHaveLength(2);
    expect(findMatches(lines, '')).toEqual([]);
  });

  it('cuts a line into plain and matching parts', () => {
    expect(highlight('an Apple a day', 'a')).toEqual([
      { text: 'a', hit: true },
      { text: 'n ', hit: false },
      { text: 'A', hit: true },
      { text: 'pple ', hit: false },
      { text: 'a', hit: true },
      { text: ' d', hit: false },
      { text: 'a', hit: true },
      { text: 'y', hit: false },
    ]);
    expect(highlight('plain', '')).toEqual([{ text: 'plain', hit: false }]);
    expect(highlight('', 'x')).toEqual([{ text: '', hit: false }]);
  });
});

describe('lineRange', () => {
  it('reads the old viewer links, clamped to the file', () => {
    expect(lineRange('3', '5', 10)).toEqual({ first: 3, last: 5 });
    expect(lineRange('8', '50', 10)).toEqual({ first: 8, last: 10 });
    expect(lineRange('4', undefined, 10)).toEqual({ first: 4, last: 4 });
    expect(lineRange('6', '2', 10)).toEqual({ first: 6, last: 6 });
    expect(lineRange(undefined, '5', 10)).toBeNull();
    expect(lineRange('0', '5', 10)).toBeNull();
    expect(lineRange('2', '3', 0)).toBeNull();
  });
});

describe('mergeBacklog', () => {
  it('adds only the lines after what is already shown', () => {
    expect(mergeBacklog(['a', 'b', 'c'], ['b', 'c', 'd', 'e'])).toEqual({ added: ['d', 'e'], gap: false });
    expect(mergeBacklog(['a', 'b', 'c'], ['a', 'b', 'c'])).toEqual({ added: [], gap: false });
  });

  it('takes everything on a first connect', () => {
    expect(mergeBacklog([], ['x', 'y'])).toEqual({ added: ['x', 'y'], gap: false });
  });

  it('marks a gap when nothing overlaps (more lines came than the backlog holds)', () => {
    expect(mergeBacklog(['a', 'b'], ['x', 'y'])).toEqual({ added: ['x', 'y'], gap: true });
    expect(mergeBacklog(['a'], [])).toEqual({ added: [], gap: false });
  });
});

describe('streamPath', () => {
  it('encodes each part twice, since the route decodes twice', () => {
    expect(streamPath('logs/100%.log')).toBe('logs/100%2525.log');
    expect(streamPath('a b/c#d.txt')).toBe('a%2520b/c%2523d.txt');
  });
});
