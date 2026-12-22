// The signs guide (ⓘ): a row per sign allowed here, @everyone only in a group,
// what naming someone does where the text is seen, a pressed sign handed back
// once the guide has closed, and ⓘ beside a field.
import type { Signal } from '@preact/signals';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { describe, expect, it, vi } from 'vitest';
import type { RefKind } from '@contracts/refs';
import { TextArea } from '../field';
import { breakpoint, type Breakpoint } from '../layout/breakpoint';
import { RefGuide, RefGuideButton, guideKinds } from './guide';
import { SignBar } from './signbar';

function Guide({ kinds, everyone = false, onSign }: Readonly<{ kinds?: readonly RefKind[]; everyone?: boolean; onSign?: (sign: string) => void }>) {
  const [open, setOpen] = useState(true);
  return <RefGuide open={open} kinds={kinds} everyone={everyone} onClose={() => setOpen(false)} onSign={onSign} />;
}

describe('the signs guide', () => {
  it('shows each sign allowed here with an example', () => {
    render(<Guide kinds={['person', 'contact', 'tag', 'list', 'line', 'file']} onSign={() => undefined} />);
    for (const label of ['Type @ for Person', 'Type # for Tag', 'Type $$ for List', 'Type $$/ for List line', 'Type ~/ for File']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    expect(screen.queryByRole('button', { name: /for Poll/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Everyone here/ })).toBeNull();
    expect(screen.getByText('$$groceries/milk')).toBeTruthy();
    expect(screen.getByText('Good to know')).toBeTruthy();
    // A list's line comes right after the list.
    const order = screen.getAllByRole('button', { name: /^Type / }).map((button) => button.getAttribute('aria-label'));
    expect(order.indexOf('Type $$/ for List line')).toBe(order.indexOf('Type $$ for List') + 1);
  });

  it('offers @everyone in a group chat', () => {
    render(<Guide kinds={['person']} everyone onSign={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Type @ for Everyone here' })).toBeTruthy();
  });

  it('hands back a pressed sign once it has closed', async () => {
    const onSign = vi.fn();
    render(<Guide kinds={['list', 'poll']} onSign={onSign} />);
    fireEvent.click(screen.getByRole('button', { name: 'Type %% for Poll' }));
    await waitFor(() => expect(onSign).toHaveBeenCalledWith('%%', 'poll'));
    expect(onSign).toHaveBeenCalledTimes(1);
  });

  it('is only words when nothing can be typed', () => {
    render(<Guide kinds={['tag']} />);
    expect(screen.getByText('#invoices')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Type/ })).toBeNull();
  });

  it('says what naming someone does where the text is seen', () => {
    const { unmount } = render(<RefGuide open kinds={['person', 'group']} place="lists.item" onClose={() => undefined} />);
    expect(screen.getByText(/put on the line if you can add people/)).toBeTruthy();
    unmount();
    render(<RefGuide open kinds={['person', 'group']} place="calendar.event" onClose={() => undefined} />);
    expect(screen.getByText('Someone by name.')).toBeTruthy();
    expect(screen.getByText('A group, as it is now: whoever is in it.')).toBeTruthy();
    cleanup();
    render(<RefGuide open kinds={['person', 'mail']} place="mail.email" onClose={() => undefined} />);
    expect(screen.getByText("Someone by name. They're added to To.")).toBeTruthy();
  });

  it('has no sign bar tip where the box has no sign bar', () => {
    (breakpoint() as Signal<Breakpoint>).value = 'phone';
    try {
      const { unmount } = render(<RefGuide open kinds={['tag']} onClose={() => undefined} />);
      expect(screen.getByText(/The bar above the keyboard/)).toBeTruthy();
      unmount();
      render(<RefGuide open kinds={['tag']} signBar={false} onClose={() => undefined} />);
      expect(screen.queryByText(/The bar above the keyboard/)).toBeNull();
      expect(screen.queryByText(/Ctrl\+K/)).toBeNull();
    } finally {
      (breakpoint() as Signal<Breakpoint>).value = 'desktop';
    }
  });

  it('ⓘ beside a field opens it without taking the caret from the box', () => {
    const onOpen = vi.fn();
    render(<TextArea label="Notes" value="" onValue={() => undefined} labelAction={<RefGuideButton onOpen={onOpen} />} />);
    const button = screen.getByRole('button', { name: 'Signs and references' });
    expect(fireEvent.mouseDown(button)).toBe(false);
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // The label still names the box.
    expect(screen.getByRole('textbox', { name: 'Notes' })).toBeTruthy();
  });

  it('counts a contact as a person', () => {
    expect(guideKinds(['contact', 'group'])).toEqual(['person', 'group']);
  });
});

describe('the sign bar', () => {
  it('has ⓘ only when there is a guide to open', () => {
    const onGuide = vi.fn();
    const { rerender } = render(<SignBar open kinds={['person']} onSign={() => undefined} onPicker={() => undefined} />);
    expect(screen.queryByRole('button', { name: 'Signs and references' })).toBeNull();
    rerender(<SignBar open kinds={['person']} onSign={() => undefined} onPicker={() => undefined} onGuide={onGuide} />);
    fireEvent.click(screen.getByRole('button', { name: 'Signs and references' }));
    expect(onGuide).toHaveBeenCalledTimes(1);
  });
});
