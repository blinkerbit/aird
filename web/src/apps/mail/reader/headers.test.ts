import { describe, expect, it } from 'vitest';
import type { Email } from '../data/types';
import { listName, spamScore } from './headers';

const email = (headers: Record<string, unknown>): Email => ({ id: 'm1', ...headers });

describe('spamScore', () => {
  it('reads the score from whichever spam header there is', () => {
    expect(spamScore(email({ 'header:X-Spam-Score:asText': ' 5.3 ' }))).toBeCloseTo(5.3);
    expect(spamScore(email({ 'header:X-Spam-Status:asText': 'Yes, score=7.2 required=5.0 tests=X' }))).toBeCloseTo(7.2);
    expect(spamScore(email({ 'header:X-Spam-Result:asText': 'score=-1.5' }))).toBe(-1.5);
    expect(spamScore(email({ 'header:X-Spam-Status:asText': 'No, hits=2 required=5' }))).toBe(2);
    expect(spamScore(email({ 'header:X-Spam-Score:asText': 'none' }))).toBeNull();
    expect(spamScore(email({}))).toBeNull();
    // An empty header gives way to the next one.
    expect(spamScore(email({ 'header:X-Spam-Score:asText': ' ', 'header:X-Spam-Status:asText': 'Yes, score=7.2 required=5.0' }))).toBeCloseTo(7.2);
  });
});

describe('listName', () => {
  const name = (id: string | null) => listName({ id, oneClick: false, urls: [] });

  it("reads the list's name, else its id", () => {
    expect(name('Harbour weekly <weekly.harbour.example>')).toBe('Harbour weekly');
    expect(name('"Quoted"<q.example>')).toBe('Quoted');
    expect(name('<weekly.harbour.example>')).toBe('weekly.harbour.example');
    expect(name('plain.list.example')).toBe('plain.list.example');
    expect(name(null)).toBeNull();
  });

  it('copes with odd brackets', () => {
    expect(name('x <a<b> y')).toBe('x  y');
    expect(name('only <unclosed')).toBe('only <unclosed');
    expect(name('a <> b <c>')).toBe('a  b <c>');
    expect(name('<><x.example>')).toBe('<x.example>');
    expect(name('<> <x.example>')).toBe('<x.example>');
    expect(name('<>')).toBeNull();
    expect(name('<>>')).toBe('>');
    expect(name(' <<a> ')).toBe('<a');
  });
});
