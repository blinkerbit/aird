// The query language: parsing, printing, values, suggestions and the search box.
import { fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { describe, expect, it, vi } from 'vitest';
import type { QueryNode } from '@contracts/query';
import { plainDate } from '@lib/time';
import {
  ageStart,
  applySuggestion,
  caretContext,
  commonFields,
  mapTerms,
  parseAge,
  parseQuery,
  parseQueryDate,
  parseSize,
  printQuery,
  QueryInput,
  removeToken,
  suggestionsAt,
  termsOf,
  unsupportedFields,
} from '@query';
import type { FieldDef, ValueSuggester } from '@query';

const term = (field: string | null, value: string, extra: Partial<Extract<QueryNode, { op: 'term' }>> = {}): QueryNode => ({
  op: 'term',
  field,
  value,
  quoted: false,
  cmp: '=',
  ...extra,
});

describe('parse', () => {
  it('reads fields, negation, groups, phrases and comparisons', () => {
    const { node, problems } = parseQuery('from:ana has:attachment -in:trash (subject:"q3 plan" OR tag:work) larger:5MB');
    expect(problems).toEqual([]);
    expect(node).toEqual({
      op: 'and',
      children: [
        term('from', 'ana'),
        term('has', 'attachment'),
        { op: 'not', child: term('in', 'trash') },
        { op: 'or', children: [term('subject', 'q3 plan', { quoted: true }), term('tag', 'work')] },
        term('larger', '5MB', { cmp: '>' }),
      ],
    });
  });

  it('binds OR tighter than words side by side, like Gmail', () => {
    expect(parseQuery('a OR b c').node).toEqual({ op: 'and', children: [{ op: 'or', children: [term(null, 'a'), term(null, 'b')] }, term(null, 'c')] });
    expect(parseQuery('a | b').node).toEqual({ op: 'or', children: [term(null, 'a'), term(null, 'b')] });
    expect(parseQuery('-(a b)').node).toEqual({ op: 'not', child: { op: 'and', children: [term(null, 'a'), term(null, 'b')] } });
  });

  it('keeps unknown fields, times and links as plain text', () => {
    expect(parseQuery('https://x.com/a 10:30 foo:bar').node).toEqual({
      op: 'and',
      children: [term(null, 'https://x.com/a'), term(null, '10:30'), term(null, 'foo:bar')],
    });
    // A field the section added is understood.
    expect(parseQuery('foo:bar', { fields: ['foo'] }).node).toEqual(term('foo', 'bar'));
  });

  it('reads explicit comparisons', () => {
    expect(parseQuery('after:>=2026-01-01 larger:<1MB').node).toEqual({
      op: 'and',
      children: [term('after', '2026-01-01', { cmp: '>=' }), term('larger', '1MB', { cmp: '<' })],
    });
  });

  it('says what does not add up, and still reads the rest', () => {
    expect(parseQuery('(a b').problems).toEqual([{ kind: 'unclosed', at: 0 }]);
    expect(parseQuery('a) b').problems).toEqual([{ kind: 'unopened', at: 1 }]);
    expect(parseQuery('OR a').problems).toEqual([{ kind: 'dangling-or', at: 0 }]);
    expect(parseQuery('OR a').node).toEqual(term(null, 'a'));
    expect(parseQuery('   ').node).toBeNull();
    expect(parseQuery('from:').node).toBeNull();
  });

  it('prints what it reads', () => {
    for (const text of [
      'from:ana has:attachment -in:trash (subject:"q3 plan" OR tag:work) larger:5MB',
      'a OR b c',
      '-(a b) "x:y" "say \\"hi\\""',
      'after:>=2026-01-01 smaller:1MB before:2026-02-01',
      '(a b) OR c',
    ]) {
      const { node } = parseQuery(text);
      expect(parseQuery(printQuery(node)).node).toEqual(node);
    }
    expect(printQuery(parseQuery('larger:5MB  -from:ana').node)).toBe('larger:5MB -from:ana');
  });
});

describe('values and trees', () => {
  it('reads sizes, ages and dates', () => {
    expect(parseSize('5MB')).toBe(5 * 1024 ** 2);
    expect(parseSize('1.5 GB')).toBe(Math.round(1.5 * 1024 ** 3));
    expect(parseSize('500k')).toBe(500 * 1024);
    expect(parseSize('big')).toBeNull();
    expect(parseAge('7d')).toEqual({ amount: 7, unit: 'd' });
    const today = plainDate(2026, 12, 9);
    expect(ageStart({ amount: 2, unit: 'w' }, today)).toEqual(plainDate(2026, 11, 25));
    expect(parseQueryDate('2026/01/31', today)).toEqual(plainDate(2026, 1, 31));
    expect(parseQueryDate('yesterday', today)).toEqual(plainDate(2026, 12, 8));
  });

  it('walks terms', () => {
    const { node } = parseQuery('from:ana -(in:trash OR tag:x) hello');
    expect(termsOf(node).map(({ term: one, negated }) => `${negated ? '-' : ''}${one.field ?? ''}:${one.value}`)).toEqual([
      'from:ana',
      '-in:trash',
      '-tag:x',
      ':hello',
    ]);
    expect(unsupportedFields(node, ['from', 'in'])).toEqual(['tag']);
    expect(printQuery(mapTerms(node, (one) => (one.field === 'tag' ? null : one)))).toBe('from:ana -in:trash hello');
  });
});

const FIELDS: FieldDef[] = commonFields(['from', 'is', 'larger', 'before'], {
  is: {
    choices: [
      { value: 'unread', label: 'core.query.field.is' },
      { value: 'starred', label: 'core.query.field.has' },
    ],
  },
});

describe('suggestions', () => {
  const at = (text: string, caret = text.length) => {
    const { tokens } = parseQuery(text, { fields: FIELDS.map((field) => field.name) });
    return caretContext(text, tokens, caret, FIELDS);
  };

  it('offers field names for a word being typed, and values for a field', () => {
    const fields = suggestionsAt(at('hello fr'), FIELDS);
    expect(fields.items.map((item) => (item.kind === 'field' ? item.field.name : ''))).toEqual(['from']);
    expect(applySuggestion('hello fr', fields.items[0]!)).toEqual({ text: 'hello from:', caret: 11 });

    const negated = suggestionsAt(at('-fr'), FIELDS).items[0]!;
    expect(applySuggestion('-fr', negated).text).toBe('-from:');

    const choices = suggestionsAt(at('is:un'), FIELDS);
    expect(choices.items.map((item) => (item.kind === 'value' ? item.value.value : ''))).toEqual(['unread']);
    expect(applySuggestion('is:un x', choices.items[0]!)).toEqual({ text: 'is:unread x', caret: 10 });

    expect(suggestionsAt(at('larger:'), FIELDS).items).toHaveLength(4);
    expect(suggestionsAt(at('from:an'), FIELDS)).toEqual({ items: [], lookup: true });
    expect(suggestionsAt(at('hello '), FIELDS).items).toEqual([]);
  });

  it('offers days for dates, and quotes values that need it', () => {
    expect(suggestionsAt(at('before:'), FIELDS).items.map((item) => (item.kind === 'value' ? item.value.value : ''))).toEqual(['today', 'yesterday']);
    expect(suggestionsAt(at('before:2026-1-5'), FIELDS).items.map((item) => (item.kind === 'value' ? item.value.value : ''))).toEqual(['2026-01-05']);
    const picked = applySuggestion('from:', { kind: 'value', field: FIELDS[0]!, value: { value: 'Ana Silva' }, from: 5, to: 5 });
    expect(picked.text).toBe('from:"Ana Silva" ');
  });

  it('removes one filter from the text', () => {
    const text = 'a from:ana  b';
    const token = parseQuery(text).tokens[1]!;
    expect(removeToken(text, token)).toBe('a b');
  });
});

describe('QueryInput', () => {
  function Box({ suggest, onSubmit }: Readonly<{ suggest?: ValueSuggester; onSubmit?: (text: string) => void }>) {
    const [text, setText] = useState('');
    return (
      <>
        <QueryInput label="Search mail" value={text} onValue={setText} fields={FIELDS} {...(suggest ? { suggest } : {})} {...(onSubmit ? { onSubmit } : {})} />
        <output data-testid="text">{text}</output>
      </>
    );
  }

  it('suggests a field, then a value from the section, then shows it as a chip', async () => {
    const suggest = vi.fn<ValueSuggester>(() => Promise.resolve([{ value: 'ana@example.com', label: 'Ana Silva' }]));
    render(<Box suggest={suggest} />);
    const box = screen.getByRole('combobox', { name: 'Search mail' });
    box.focus();
    fireEvent.input(box, { target: { value: 'fr' } });
    expect(await screen.findByRole('option', { name: /From/ })).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByTestId('text').textContent).toBe('from:');

    fireEvent.input(box, { target: { value: 'from:an' } });
    const option = await screen.findByRole('option', { name: 'Ana Silva' });
    expect(suggest).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'from' }), 'an', expect.any(AbortSignal));
    fireEvent.click(option);
    expect(screen.getByTestId('text').textContent).toBe('from:ana@example.com ');

    box.blur();
    const chip = await screen.findByRole('button', { name: 'Remove From: ana@example.com' });
    fireEvent.click(chip);
    expect(screen.getByTestId('text').textContent).toBe('');
  });

  it('words chips plainly', async () => {
    function Fixed() {
      return <QueryInput label="Search mail" value="is:unread -in:trash larger:5MB" onValue={() => undefined} fields={[...FIELDS, ...commonFields(['in'])]} />;
    }
    render(<Fixed />);
    expect(await screen.findByRole('button', { name: 'Remove Is' })).toBeTruthy(); // the choice's own label
    expect(screen.getByRole('button', { name: 'Remove Not in: trash' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Larger than: 5MB' })).toBeTruthy();
  });

  it('submits on Enter and clears on Escape', () => {
    const onSubmit = vi.fn();
    render(<Box onSubmit={onSubmit} />);
    const box = screen.getByRole('combobox');
    box.focus();
    fireEvent.input(box, { target: { value: 'hello' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('hello');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.getByTestId('text').textContent).toBe('');
  });
});
