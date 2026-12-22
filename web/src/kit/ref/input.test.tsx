// useRefInput in a textarea, end to end with the fake kind: suggestions under
// the caret, the Enter rule, Escape and "Keep as text", input methods, undo,
// Backspace, Ctrl/⌘+K, the phone's sign bar, paste, and the access questions.
import type { Signal } from '@preact/signals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useRef, useState } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RefOption, RefPlace } from '@contracts/refs';
import { noteUse } from '@lib/refs/frecency';
import { DialogHost } from '../dialog';
import { breakpoint, type Breakpoint } from '../layout/breakpoint';
import { useRefInput, type PickedRef } from './input';
import { fakeItem, fakeListKind, setupFakeRefs, type FakeRefs } from './testing';

const OPTIONS: RefOption[] = [
  { kind: 'list', id: 'L1', name: 'groceries', title: 'Groceries' },
  { kind: 'list', id: 'L2', name: 'trip', title: 'Trip packing' },
];

let refs: FakeRefs | null = null;

afterEach(() => {
  (breakpoint() as Signal<Breakpoint>).value = 'desktop';
  refs?.cleanup();
  refs = null;
});

interface BoxProps {
  readonly onSend?: (text: string) => void;
  readonly onPicked?: (picked: PickedRef) => void;
  readonly place?: RefPlace;
}

function Box({ onSend, onPicked, place }: BoxProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const refsUi = useRefInput(ref, { onPicked, place });
  return (
    <>
      <textarea
        ref={ref}
        aria-label="Message"
        value={text}
        onInput={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            onSend?.(event.currentTarget.value);
          }
        }}
      />
      {refsUi.ui}
      <DialogHost />
    </>
  );
}

function setup(kind = fakeListKind(OPTIONS)) {
  refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries'), fakeItem('trip', 'Trip packing')], kinds: [kind] });
  return refs;
}

function box(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
}

/** Type so the text becomes `text`, caret at its end (or at '|'). */
function type(text: string, composing = false) {
  const el = box();
  const caret = text.includes('|') ? text.indexOf('|') : text.length;
  const value = text.replace('|', '');
  el.focus();
  el.value = value;
  el.setSelectionRange(caret, caret);
  fireEvent.input(el, { isComposing: composing, inputType: 'insertText' });
}

function key(name: string, init: KeyboardEventInit = {}) {
  return fireEvent.keyDown(box(), { key: name, ...init });
}

describe('suggestions while typing', () => {
  it('shows matches under the caret and Enter picks once a name is typed', async () => {
    setup();
    const onSend = vi.fn();
    const onPicked = vi.fn();
    render(<Box onSend={onSend} onPicked={onPicked} />);
    type('Buy $$gro');
    const option = await screen.findByRole('option', { name: /Groceries/ });
    expect(option).toBeTruthy();
    // A <textarea> may not carry aria-expanded (axe: aria-allowed-attr); the list is announced through these.
    expect(box().hasAttribute('aria-expanded')).toBe(false);
    expect(box().getAttribute('aria-autocomplete')).toBe('list');
    expect(box().getAttribute('aria-controls')).toBeTruthy();
    expect(box().getAttribute('aria-activedescendant')).toBe(option.id);
    key('Enter');
    await waitFor(() => expect(box().value).toBe('Buy $$groceries '));
    expect(onSend).not.toHaveBeenCalled();
    expect(onPicked).toHaveBeenCalledWith(expect.objectContaining({ token: { kind: 'list', name: 'groceries' }, text: '$$groceries' }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });

  it('with only the sign typed, Enter sends; after an arrow it picks', async () => {
    setup();
    noteUse(OPTIONS[1]!, 'trip');
    const onSend = vi.fn();
    render(<Box onSend={onSend} />);
    type('$$');
    await screen.findByRole('option', { name: /Trip packing/ });
    expect(screen.getByText('Recent')).toBeTruthy();
    key('Enter');
    expect(onSend).toHaveBeenCalledWith('$$');
    onSend.mockClear();
    type('$$ ');
    type('$$');
    await screen.findByRole('option', { name: /Trip packing/ });
    key('ArrowDown');
    key('ArrowUp');
    key('Enter');
    await waitFor(() => expect(box().value).toBe('$$trip '));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('$$ with words offers a line from any list, and picks it as $$<list>/<line>', async () => {
    const line = fakeListKind([{ kind: 'line', id: 'it-1', title: 'Hello i am the bugs bunny', subtitle: 'bug fix' }], {
      kind: 'line',
      icon: 'check',
      label: 'core.refs.kind.line',
      name: () => Promise.resolve('bug-fix/hello-i-am-the-bugs-bunny-ab12'),
    });
    refs = setupFakeRefs({ kinds: [fakeListKind(OPTIONS), line] });
    render(<Box />);
    type('$$bunny');
    await screen.findByRole('option', { name: /Hello i am the bugs bunny/ });
    key('Enter');
    await waitFor(() => expect(box().value).toBe('$$bug-fix/hello-i-am-the-bugs-bunny-ab12 '));
  });

  it('Escape keeps what was typed, and Enter then sends', async () => {
    setup();
    const onSend = vi.fn();
    render(<Box onSend={onSend} />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    key('Escape');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    key('Enter');
    expect(onSend).toHaveBeenCalledWith('$$gro');
    expect(box().value).toBe('$$gro');
  });

  it('"Keep as text" does the same', async () => {
    setup();
    render(<Box />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    fireEvent.click(screen.getByRole('button', { name: /Keep as text/ }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(box().value).toBe('$$gro');
  });

  it('a click on a suggestion picks it', async () => {
    setup();
    render(<Box />);
    type('see $$tr| and more');
    fireEvent.click(await screen.findByRole('option', { name: /Trip packing/ }));
    await waitFor(() => expect(box().value).toBe('see $$trip and more'));
  });

  it('says when nothing matches', async () => {
    setup();
    render(<Box />);
    type('$$zzz');
    expect(await screen.findByText('No matches')).toBeTruthy();
  });

  it('shows nothing while an input method is composing, then catches up', async () => {
    setup();
    const onSend = vi.fn();
    render(<Box onSend={onSend} />);
    fireEvent.compositionStart(box());
    type('$$gro', true);
    await act(async () => {
      await new Promise((done) => setTimeout(done, 200));
    });
    expect(screen.queryByRole('listbox')).toBeNull();
    key('Enter', { isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(box());
    expect(await screen.findByRole('option', { name: /Groceries/ })).toBeTruthy();
  });
});

describe('editing around references', () => {
  it('Ctrl/⌘+Z right after a pick gives back what was typed', async () => {
    setup();
    render(<Box />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    key('Enter');
    await waitFor(() => expect(box().value).toBe('$$groceries '));
    key('z', { ctrlKey: true });
    expect(box().value).toBe('$$gro');
  });

  it('the first Backspace after a reference selects it; the next one deletes as usual', async () => {
    setup();
    render(<Box />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    key('Enter');
    await waitFor(() => expect(box().value).toBe('$$groceries '));
    // Caret right after the token (before the space).
    box().setSelectionRange(11, 11);
    const first = key('Backspace');
    expect(first).toBe(false);
    expect([box().selectionStart, box().selectionEnd]).toEqual([0, 11]);
    const second = key('Backspace');
    expect(second).toBe(true);
  });

  it('pasting an Aird link puts in its token', async () => {
    setup();
    render(<Box />);
    type('see ');
    const data = { getData: (kind: string) => (kind === 'text/plain' ? `${location.origin}/r/poll/trip` : '') };
    fireEvent.paste(box(), { clipboardData: data });
    await waitFor(() => expect(box().value).toBe('see %%trip '));
  });

  it('pasting other text is left to the browser', () => {
    setup();
    render(<Box />);
    type('see ');
    const data = { getData: () => 'just words' };
    expect(fireEvent.paste(box(), { clipboardData: data })).toBe(true);
  });
});

describe('the picker for every kind', () => {
  it('opens with Ctrl+K and inserts at the caret', async () => {
    setup();
    render(<Box />);
    type('Bring ');
    expect(key('k', { ctrlKey: true })).toBe(false);
    const dialog = await screen.findByRole('dialog', { name: 'Insert a reference' });
    const search = dialog.querySelector('input')!;
    fireEvent.input(search, { target: { value: 'trip' } });
    await screen.findByRole('option', { name: /Trip packing/ });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(box().value).toBe('Bring $$trip '));
  });

  it('Enter with nothing typed picks nothing', async () => {
    setup();
    render(<Box />);
    type('x ');
    key('k', { metaKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Insert a reference' });
    const search = dialog.querySelector('input')!;
    await screen.findByRole('option', { name: /Groceries/ });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(box().value).toBe('x ');
  });
});

describe('the sign bar (phones)', () => {
  it('shows while the box has focus and puts in a sign', async () => {
    setup();
    (breakpoint() as Signal<Breakpoint>).value = 'phone';
    render(<Box />);
    type('Hi');
    const bar = await screen.findByRole('toolbar', { name: 'Insert a reference' });
    const list = screen.getByRole('button', { name: 'Insert $$ (List)' });
    expect(bar.contains(list)).toBe(true);
    // Pressing a sign never takes focus from the box.
    expect(fireEvent.pointerDown(list)).toBe(false);
    fireEvent.click(list);
    expect(box().value).toBe('Hi $$');
    expect(await screen.findByRole('option', { name: /Groceries/ })).toBeTruthy();
  });

  it('has ⓘ for the signs guide; a sign pressed there is typed in the box', async () => {
    setup();
    (breakpoint() as Signal<Breakpoint>).value = 'phone';
    render(<Box />);
    type('Hi');
    fireEvent.click(await screen.findByRole('button', { name: 'Signs and references' }));
    expect(await screen.findByRole('dialog', { name: 'Point at anything' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Type $$ for List' }));
    await waitFor(() => expect(box().value).toBe('Hi $$'));
    expect(await screen.findByRole('option', { name: /Groceries/ })).toBeTruthy();
  });

  it('is not there on desktop', () => {
    setup();
    render(<Box />);
    type('Hi');
    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});

describe('access questions', () => {
  it('asks to give the people here access, and shares when they say yes', async () => {
    const share = vi.fn(() => Promise.resolve());
    const needsAccess = vi.fn((_option: RefOption, people: readonly string[]) => Promise.resolve(people.filter((name) => name !== 'cy')));
    setup(fakeListKind(OPTIONS, { share, needsAccess }));
    const place: RefPlace = { kind: 'chat.conversation', id: 'c1', people: () => ['ana', 'ben', 'cy'], canShare: () => true };
    render(<Box place={place} />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    key('Enter');
    const dialog = await screen.findByRole('dialog', { name: 'Give people here access?' });
    expect(dialog.textContent).toContain('1 person here can');
    fireEvent.click(screen.getByRole('button', { name: 'Give access' }));
    await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({ id: 'L1' }), ['ben']));
  });

  it('hands the answer to the place when it wants to decide later', async () => {
    const share = vi.fn(() => Promise.resolve());
    const onAnswer = vi.fn();
    setup(fakeListKind(OPTIONS, { share }));
    const place: RefPlace = { kind: 'mail.email', id: 'draft', people: () => ['ben'], canShare: () => true, onAnswer };
    render(<Box place={place} />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    key('Enter');
    await screen.findByRole('dialog', { name: 'Give people here access?' });
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ question: 'access', yes: false, people: ['ben'] })));
    expect(share).not.toHaveBeenCalled();
  });

  it('asks nothing when you are alone, or the place may not share', async () => {
    const share = vi.fn(() => Promise.resolve());
    setup(fakeListKind(OPTIONS, { share }));
    render(<Box place={{ kind: 'chat.conversation', id: 'c1', people: () => ['ana'], canShare: () => true }} />);
    type('$$gro');
    await screen.findByRole('option', { name: /Groceries/ });
    key('Enter');
    await waitFor(() => expect(box().value).toBe('$$groceries '));
    await act(async () => {
      await new Promise((done) => setTimeout(done, 50));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
