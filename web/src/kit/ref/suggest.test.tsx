// The suggestion list's keys and contents: people and contacts mixed (a
// contact who is also a person shows once), Tab, modifier keys, wrap-around,
// the spoken status, and the picker's memory putting recent picks first.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useRef, useState } from 'preact/hooks';
import { afterEach, describe, expect, it } from 'vitest';
import type { RefKindDef, RefOption } from '@contracts/refs';
import { forgetUses, noteUse, rankOptions, useScore } from '@lib/refs/frecency';
import { useRefInput } from './input';
import { kindsForTrigger, suggestKinds } from './suggest';
import { fakeListKind, setupFakeRefs, type FakeRefs } from './testing';

const PEOPLE: RefOption[] = [
  { kind: 'person', id: 'ben', name: 'ben', title: 'Ben Ito', subtitle: 'ben', avatar: { username: 'ben', email: 'ben@x.org' } },
  { kind: 'person', id: 'bea', name: 'bea', title: 'Bea Roy', subtitle: 'bea' },
];
const CONTACTS: RefOption[] = [
  { kind: 'contact', id: 'c1', name: 'ben-c1', title: 'Ben (contact)', avatar: { email: 'BEN@x.org' } },
  { kind: 'contact', id: 'c2', name: 'bert-c2', title: 'Bert Plumber', avatar: { email: 'bert@y.org' } },
];
const LISTS: RefOption[] = [
  { kind: 'list', id: 'L1', name: 'beans', title: 'Beans' },
  { kind: 'list', id: 'L2', name: 'beer', title: 'Beer run' },
  { kind: 'list', id: 'L3', name: 'bed', title: 'Bedroom' },
];

function kindOf(kind: 'person' | 'contact', options: readonly RefOption[]): RefKindDef {
  return {
    ...fakeListKind(options),
    kind,
    icon: kind === 'person' ? 'at-sign' : 'contact',
    label: `core.refs.kind.${kind}`,
    href: (item) => `/${kind}/${item.name}`,
  };
}

let refs: FakeRefs | null = null;

afterEach(() => {
  refs?.cleanup();
  refs = null;
});

function Box() {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const input = useRefInput(ref);
  return (
    <>
      <textarea ref={ref} aria-label="Message" value={text} onInput={(event) => setText(event.currentTarget.value)} />
      {input.ui}
    </>
  );
}

function setup() {
  refs = setupFakeRefs({ kinds: [kindOf('person', PEOPLE), kindOf('contact', CONTACTS), fakeListKind(LISTS)] });
  render(<Box />);
}

function box(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
}

function type(value: string) {
  const el = box();
  el.focus();
  el.value = value;
  el.setSelectionRange(value.length, value.length);
  fireEvent.input(el);
}

const key = (name: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(box(), { key: name, ...init });
const activeText = () => document.getElementById(box().getAttribute('aria-activedescendant') ?? '')?.textContent ?? '';

describe('suggestions', () => {
  it('@ mixes people and contacts, a contact who is a person once', async () => {
    setup();
    type('@be');
    await screen.findByRole('option', { name: /Ben Ito/ });
    await screen.findByRole('option', { name: /Bert Plumber/ });
    expect(screen.queryByRole('option', { name: /Ben \(contact\)/ })).toBeNull();
    expect(screen.getByText('Person')).toBeTruthy();
  });

  it('arrows wrap around and the active row is announced', async () => {
    setup();
    type('$$be');
    await screen.findByRole('option', { name: /Beans/ });
    expect(activeText()).toContain('Beans');
    key('ArrowUp');
    await waitFor(() => expect(activeText()).toContain('Bedroom'));
    key('ArrowDown');
    await waitFor(() => expect(activeText()).toContain('Beans'));
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe('Beans');
  });

  it('says how many there are before the arrows are used', async () => {
    setup();
    type('$$be');
    await screen.findByRole('option', { name: /Beans/ });
    await waitFor(() => expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe('3 suggestions'));
  });

  it('Tab picks once armed; with modifier keys the list leaves the keys alone', async () => {
    setup();
    type('$$bee');
    await screen.findByRole('option', { name: /Beer run/ });
    expect(key('Enter', { ctrlKey: true })).toBe(true);
    expect(box().value).toBe('$$bee');
    expect(key('Tab')).toBe(false);
    await waitFor(() => expect(box().value).toBe('$$beer '));
  });

  it('Tab with only the sign typed moves focus as usual', async () => {
    setup();
    noteUse(LISTS[0]!, 'beans');
    type('$$');
    await screen.findByRole('option', { name: /Beans/ });
    expect(key('Tab')).toBe(true);
    expect(box().value).toBe('$$');
  });

  it('kindsForTrigger', () => {
    expect(kindsForTrigger({ kind: 'person' })).toEqual(['person', 'contact']);
    expect(kindsForTrigger({ kind: 'person' }, ['person'])).toEqual(['person']);
    expect(kindsForTrigger({ kind: 'list' }, ['person'])).toEqual([]);
  });

  it('suggestKinds: $$ with words finds lines too, where lines are allowed', () => {
    expect(suggestKinds({ kind: 'list', query: 'bunny' })).toEqual(['list', 'line']);
    expect(suggestKinds({ kind: 'list', query: '' })).toEqual(['list']);
    expect(suggestKinds({ kind: 'list', query: 'b' })).toEqual(['list']);
    expect(suggestKinds({ kind: 'list', query: 'bunny' }, ['list'])).toEqual(['list']);
    expect(suggestKinds({ kind: 'line', query: 'bunny' })).toEqual(['line']);
    expect(suggestKinds({ kind: 'person', query: 'an' })).toEqual(['person', 'contact']);
  });
});

describe('the picker’s memory', () => {
  it('puts what you pick most first, fading over weeks, per person', () => {
    refs = setupFakeRefs();
    const now = Date.UTC(2026, 11, 20);
    noteUse(LISTS[2]!, 'bed', now - 60 * 24 * 3600 * 1000);
    noteUse(LISTS[1]!, 'beer', now);
    noteUse(LISTS[1]!, 'beer', now);
    expect(rankOptions(LISTS, now).map((option) => option.id)).toEqual(['L2', 'L3', 'L1']);
    expect(useScore(LISTS[1]!, now)).toBeCloseTo(2, 5);
    expect(useScore(LISTS[2]!, now)).toBeLessThan(0.1);
    // By short name too (a token typed by hand counts as the same item).
    expect(useScore({ kind: 'list', id: 'other', name: 'beer' }, now)).toBeCloseTo(2, 5);
    refs.cleanup();
    refs = setupFakeRefs({ user: 'ben' });
    expect(useScore(LISTS[1]!, now)).toBe(0);
    forgetUses();
  });
});
