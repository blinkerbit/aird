import { act, fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initials } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Check, TextField } from '@kit/field';
import { hasIcon } from '@kit/icons';
import { Tabs } from '@kit/tabs';
import { toast, Toaster, toasts } from '@kit/toast';

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('Button', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('shows busy, then a tick, for an async handler', async () => {
    let finish!: () => void;
    render(<Button onClick={() => new Promise<void>((resolve) => (finish = resolve))}>Save</Button>);
    const button = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(button);
    expect(button.dataset.phase).toBe('busy');
    expect(button.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(button); // ignored while busy
    finish();
    await flush();
    expect(button.dataset.phase).toBe('done');
    act(() => {
      vi.advanceTimersByTime(1300);
    });
    expect(button.dataset.phase).toBe('idle');
  });

  it('shows a cross and reports a failure', async () => {
    const onError = vi.fn();
    render(
      <Button onClick={() => Promise.reject(new Error('nope'))} onError={onError}>
        Send
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Send' });
    fireEvent.click(button);
    await flush();
    await flush();
    expect(button.dataset.phase).toBe('failed');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('passes refs through to the element', () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(<Button ref={ref}>Go</Button>);
    expect(ref.current?.tagName).toBe('BUTTON');
  });

  it('names icon-only buttons and reflects toggles', () => {
    render(<IconButton icon="star" label="Star" pressed />);
    const button = screen.getByRole('button', { name: 'Star' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('Toaster', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    toasts.value = [];
    vi.useRealTimers();
  });

  it('shows a toast and removes it after its time', async () => {
    render(<Toaster />);
    act(() => {
      toast('Saved');
    });
    expect(screen.getByText('Saved')).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(5100);
      await Promise.resolve();
    });
    expect(toasts.value).toHaveLength(0);
  });

  it('runs undo once and confirms it', async () => {
    const undo = vi.fn();
    render(<Toaster />);
    act(() => {
      toast({ message: 'Archived', undo });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await flush();
    await flush();
    expect(undo).toHaveBeenCalledOnce();
    expect(toasts.value.map((item) => item.message)).toEqual(['Undone.']);
  });

  it('keeps an error toast as an alert', () => {
    render(<Toaster />);
    act(() => {
      toast({ message: 'Failed', tone: 'error' });
    });
    expect(screen.getByRole('alert').textContent).toContain('Failed');
  });
});

describe('Tabs', () => {
  function Harness() {
    const [value, setValue] = useState('a');
    return (
      <Tabs
        idBase="t"
        label="Views"
        value={value}
        onChange={setValue}
        items={[
          { id: 'a', label: 'All' },
          { id: 'b', label: 'Unread', disabled: true },
          { id: 'c', label: 'Starred' },
        ]}
      />
    );
  }

  it('moves with arrow keys, skipping disabled tabs', () => {
    render(<Harness />);
    const all = screen.getByRole('tab', { name: 'All' });
    all.focus();
    fireEvent.keyDown(all, { key: 'ArrowRight' });
    const starred = screen.getByRole('tab', { name: 'Starred' });
    expect(starred.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(starred);
    fireEvent.keyDown(starred, { key: 'ArrowRight' });
    expect(all.getAttribute('aria-selected')).toBe('true');
  });
});

describe('fields', () => {
  it('links hint and error for screen readers', () => {
    render(<TextField label="Email" value="x" onValue={() => undefined} hint="Work address" error="Not an address" />);
    const input = screen.getByLabelText('Email');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const described = input.getAttribute('aria-describedby') ?? '';
    expect(described.split(' ').map((id) => document.getElementById(id)?.textContent)).toEqual(['Not an address']);
  });

  it('reveals a password on request', () => {
    render(<TextField label="Password" type="password" value="secret" onValue={() => undefined} />);
    const input = screen.getByLabelText('Password');
    expect(input.getAttribute('type')).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(input.getAttribute('type')).toBe('text');
  });

  it('clears with the clear button', () => {
    const onValue = vi.fn();
    render(<TextField label="Name" value="Ana" onValue={onValue} clearable />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onValue).toHaveBeenCalledWith('');
  });

  it('toggles a switch', () => {
    const onChange = vi.fn();
    render(<Check label="Notifications" checked={false} onChange={onChange} variant="switch" />);
    fireEvent.click(screen.getByRole('switch', { name: 'Notifications' }));
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('chips and avatars', () => {
  it('removes a chip by its labelled button', () => {
    const onRemove = vi.fn();
    render(<Chip label="Work" color="blue" onRemove={onRemove} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Work' }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it('makes initials from names and addresses', () => {
    expect(initials({ name: 'Ana Lima' })).toBe('AL');
    expect(initials({ email: 'ben.ray@example.com' })).toBe('BR');
    expect(initials({ username: 'cleo' })).toBe('C');
    expect(initials({})).toBe('?');
  });
});

describe('icons', () => {
  it('has git-merge in the core set (GitLab merge requests)', () => {
    expect(hasIcon('git-merge')).toBe(true);
  });
});
