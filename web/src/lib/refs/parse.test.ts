// Tokens and typing (docs/references-plan.md "Edge cases → Typing"); the
// shared fixture is in parse.fixture.test.ts.
import { describe, expect, it } from 'vitest';
import {
  escapeSigns,
  findTokens,
  kindOfWord,
  MAX_REFS,
  refKey,
  splitRefs,
  tagTokenName,
  tokenText,
  triggerAt,
  unescapeSigns,
  uniqueTokens,
} from './parse';

const kinds = (text: string) => findTokens(text).map((token) => `${token.kind}:${token.name}`);

/** The trigger with the caret at '|'. */
function at(typed: string) {
  const caret = typed.indexOf('|');
  return triggerAt(typed.replace('|', ''), caret);
}

describe('findTokens', () => {
  it('finds every kind with positions and raw text', () => {
    const text = 'Buy from $$groceries-nov7-ab12, @lakshmi!';
    const [list, person] = findTokens(text);
    expect(list).toEqual({ kind: 'list', name: 'groceries-nov7-ab12', start: 9, end: 30, raw: '$$groceries-nov7-ab12' });
    expect(person).toMatchObject({ kind: 'person', name: 'lakshmi', start: 32, end: 40 });
    expect(text.slice(person!.start, person!.end)).toBe('@lakshmi');
  });

  it('reads a list line', () => {
    expect(kinds('tick $$groceries/milk-ab12 now')).toEqual(['line:groceries/milk-ab12']);
  });

  it('keeps repeats and stops at the limit', () => {
    expect(kinds('@ben and @ben')).toEqual(['person:ben', 'person:ben']);
    const many = Array.from({ length: MAX_REFS + 5 }, (_, i) => `@u${i}`).join(' ');
    expect(findTokens(many)).toHaveLength(MAX_REFS);
    expect(findTokens(many, 3)).toHaveLength(3);
  });

  it('never reads inside code, a URL or a word', () => {
    expect(kinds('see https://x.org/$$groceries and www.x.org/@ben')).toEqual([]);
    expect(kinds('`$$groceries` ```\n@ben\n```')).toEqual([]);
    expect(kinds('US$$ wow!! a@b.com')).toEqual([]);
  });

  it('treats an escaped sign as text', () => {
    expect(kinds('\\$$groceries')).toEqual([]);
  });

  it('handles empty and odd input', () => {
    expect(findTokens('')).toEqual([]);
    expect(findTokens(undefined as unknown as string)).toEqual([]);
    expect(kinds('@')).toEqual([]);
    expect(kinds('$$')).toEqual([]);
  });
});

describe('triggerAt (typing)', () => {
  it('opens on a sign alone with an empty query', () => {
    expect(at('$$|')).toMatchObject({ kind: 'list', sign: '$$', query: '', start: 0, end: 2, prefixed: false });
    expect(at('hi @|')).toMatchObject({ kind: 'person', query: '', start: 3 });
  });

  it('follows the typed name', () => {
    expect(at('see $$gro|')).toMatchObject({ kind: 'list', query: 'gro', start: 4, end: 9 });
    expect(at('@@fam|')).toMatchObject({ kind: 'group', query: 'fam' });
    expect(at('#urg|')).toMatchObject({ kind: 'tag', query: 'urg' });
    expect(at('%%tr|')).toMatchObject({ kind: 'poll', query: 'tr' });
    expect(at('//sta|')).toMatchObject({ kind: 'meet', query: 'sta' });
    expect(at('>>inv|')).toMatchObject({ kind: 'mail', query: 'inv' });
    expect(at('!!den|')).toMatchObject({ kind: 'event', query: 'den' });
    expect(at('~/rep|')).toMatchObject({ kind: 'file', query: 'rep' });
  });

  it('accepts a word prefix the same way', () => {
    expect(at('list:gro|')).toMatchObject({ kind: 'list', sign: 'list:', query: 'gro', prefixed: true });
    expect(at('Person:|')).toMatchObject({ kind: 'person', prefixed: true, query: '' });
    expect(at('nothing:x|')).toBeNull();
  });

  it('turns $$list/ into a line search', () => {
    expect(at('$$groceries/mi|')).toMatchObject({ kind: 'line', list: 'groceries', query: 'mi' });
    expect(at('$$Groceries/|')).toMatchObject({ kind: 'line', list: 'groceries', query: '' });
    expect(at('$$/x|')).toBeNull();
    expect(at('$$a/b/c|')).toBeNull();
    expect(at('%%a/b|')).toBeNull();
  });

  it('reports the whole word when the caret is inside it', () => {
    expect(at('$$gro|ceries tomorrow')).toMatchObject({ query: 'gro', start: 0, end: 11 });
  });

  it('opens after an opening bracket or quote', () => {
    expect(at('("$$gr|')).toMatchObject({ kind: 'list', start: 2, query: 'gr' });
  });

  it('stays shut where a sign is not a sign', () => {
    expect(at('wow!!|')).toBeNull();
    expect(at('US$$|')).toBeNull();
    expect(at('$$$|')).toBeNull();
    expect(at('@@@|')).toBeNull();
    expect(at('##|')).toBeNull();
    expect(at('ana@exam|')).toBeNull();
    expect(at('https://x.org/$$a|')).toBeNull();
    expect(at('`$$a|`')).toBeNull();
    expect(at('$$a b|')).toBeNull();
    expect(at('\\$$a|')).toBeNull();
    expect(at('|')).toBeNull();
  });

  it('closes once the word has a character no name has', () => {
    expect(at('$$gro,|')).toBeNull();
    expect(at('@ben)|')).toBeNull();
  });

  it('keeps the caret within the text', () => {
    expect(triggerAt('$$a', 99)).toMatchObject({ query: 'a' });
    expect(triggerAt('$$a', -4)).toBeNull();
  });
});

describe('escapes and parts', () => {
  it('escapeSigns keeps every token as text, and unescapeSigns shows it without the backslash', () => {
    const text = 'Pay @ben for $$groceries today';
    const kept = escapeSigns(text);
    expect(kept).toBe('Pay \\@ben for \\$$groceries today');
    expect(findTokens(kept)).toEqual([]);
    expect(unescapeSigns(kept)).toBe(text);
  });

  it('leaves backslashes that keep nothing', () => {
    expect(unescapeSigns('C:\\temp and a\\@b')).toBe('C:\\temp and a\\@b');
    expect(escapeSigns('nothing here')).toBe('nothing here');
  });

  it('splitRefs gives plain runs and tokens in order, escapes dropped', () => {
    const parts = splitRefs('Hi @ana, \\$$x and $$groceries.');
    expect(parts.map((part) => (typeof part === 'string' ? part : `[${part.raw}]`))).toEqual(['Hi ', '[@ana]', ', $$x and ', '[$$groceries]', '.']);
  });

  it('splitRefs keeps code as typed', () => {
    expect(splitRefs('`\\$$x`')).toEqual(['`\\$$x`']);
  });
});

describe('helpers', () => {
  it('tokenText and refKey', () => {
    expect(tokenText({ kind: 'line', name: 'groceries/milk-ab12' })).toBe('$$groceries/milk-ab12');
    expect(tokenText({ kind: 'contact', name: 'mum-ab12' })).toBe('@mum-ab12');
    expect(refKey({ kind: 'poll', name: 'trip' })).toBe('poll:trip');
  });

  it('uniqueTokens keeps the first of each', () => {
    expect(uniqueTokens([{ kind: 'person', name: 'a' }, { kind: 'list', name: 'a' }, { kind: 'person', name: 'a' }])).toEqual([
      { kind: 'person', name: 'a' },
      { kind: 'list', name: 'a' },
    ]);
  });

  it('kindOfWord reads the /r/ word', () => {
    expect(kindOfWord('list')).toBe('list');
    expect(kindOfWord('LINE')).toBe('line');
    expect(kindOfWord('nope')).toBeNull();
  });

  it('tagTokenName matches the server', () => {
    expect(tagTokenName('Trip to Goa!')).toBe('trip-to-goa');
    expect(tagTokenName('  -x ')).toBe('x');
    expect(tagTokenName('Café')).toBe('café');
    expect(tagTokenName('!!!')).toBe('');
    expect(tagTokenName('t'.repeat(70))).toHaveLength(64);
    const [found] = findTokens(`#${tagTokenName('Trip to Goa')}`);
    expect(found).toMatchObject({ kind: 'tag', name: 'trip-to-goa' });
  });
});
