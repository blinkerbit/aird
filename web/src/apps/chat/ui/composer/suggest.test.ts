import { describe, expect, it } from 'vitest';
import { moveActive, replaceWord, wordAt, type Suggestion } from './suggest';

describe('composer suggestions', () => {
  it('finds the word around the caret', () => {
    expect(wordAt('hi @be there', 6)).toEqual({ start: 3, end: 6, word: '@be' });
    expect(wordAt('hi @be there', 2)).toEqual({ start: 0, end: 2, word: 'hi' });
    expect(wordAt('a  b', 2)).toEqual({ start: 2, end: 2, word: '' });
  });

  it('replaces the word and puts the caret after it', () => {
    expect(replaceWord('hi @be there', 3, 6, '@ben ')).toEqual({ text: 'hi @ben  there', caret: 8 });
  });

  it('moves the highlight round the list', () => {
    const s: Suggestion = { kind: 'mention', start: 0, end: 1, word: '@', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], active: 0 };
    expect(moveActive(s, 1).active).toBe(1);
    expect(moveActive(s, -1).active).toBe(1);
    expect(moveActive(moveActive(s, 1), 1).active).toBe(0);
  });
});
