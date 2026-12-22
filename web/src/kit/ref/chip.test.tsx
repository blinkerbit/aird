// Chips, the peek and the large viewer, end to end with a fake kind and server
// (./testing): chip states, hover intent with fake timers, press to pin,
// Escape, sliding between chips, Open large, and Ask for access.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RefToken } from '@contracts/refs';
import { RefText } from './index';
import { RefChip } from './chip';
import { RefHost } from './host';
import { HOVER_GRACE_MS, HOVER_OPEN_MS, peekState, viewerState } from './state';
import { fakeItem, setupFakeRefs, type FakeRefs } from './testing';

const groceries: RefToken = { kind: 'list', name: 'groceries' };
const trip: RefToken = { kind: 'list', name: 'trip' };
let refs: FakeRefs | null = null;

function setup(items = [fakeItem('groceries', 'Groceries'), fakeItem('trip', 'Trip packing')]) {
  refs = setupFakeRefs({ items });
  return refs;
}

afterEach(() => {
  vi.useRealTimers();
  refs?.cleanup();
  refs = null;
});

async function chip(name: string | RegExp) {
  return screen.findByRole('button', { name });
}

describe('RefChip states', () => {
  it('loads, then shows the title with a full label', async () => {
    setup();
    render(<RefChip token={groceries} />);
    const loading = screen.getByRole('button', { name: /groceries/ });
    expect(loading.dataset.state).toBe('loading');
    expect(loading.getAttribute('aria-busy')).toBe('true');
    const ok = await chip('List Groceries');
    expect(ok.dataset.state).toBe('ok');
    expect(ok.getAttribute('aria-haspopup')).toBe('dialog');
    expect(ok.getAttribute('aria-expanded')).toBe('false');
    expect(ok.textContent).toContain('Groceries');
  });

  it('greys out a deleted item', async () => {
    setup([fakeItem('groceries', 'Groceries', { state: 'gone', canOpen: false })]);
    render(<RefChip token={groceries} />);
    await waitFor(() => expect(screen.getByRole('button').dataset.state).toBe('gone'));
    expect(screen.getByRole('button').textContent).toContain('Deleted list');
  });

  it('shows a locked item it may name', async () => {
    setup([fakeItem('groceries', 'Groceries', { state: 'hidden', canOpen: false })]);
    render(<RefChip token={groceries} />);
    const locked = await chip("List Groceries, you can't open it");
    expect(locked.dataset.state).toBe('hidden');
  });

  it('is plain text when nobody may know what it is', async () => {
    setup([]);
    const { container } = render(<RefChip token={{ ...groceries, raw: '$$groceries' }} />);
    await waitFor(() => expect(container.querySelector('.kit-ref-text')).toBeTruthy());
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.textContent).toBe('$$groceries');
  });

  it('is plain text with a note when the section is off', async () => {
    setup([fakeItem('groceries', '', { state: 'hidden', canOpen: false, off: 'lists' })]);
    const { container } = render(<RefChip token={{ ...groceries, raw: '$$groceries' }} />);
    await waitFor(() => expect(container.querySelector('.kit-ref-text')?.getAttribute('title')).toBe('Lists is turned off for you'));
  });

  it('shows live progress and a live meeting', async () => {
    refs = setupFakeRefs({
      items: [fakeItem('groceries', 'Groceries', { live: { done: 3, total: 8 } }), { kind: 'meet', name: 'standup', state: 'ok', canOpen: true, title: 'Standup', live: { live: true } }],
    });
    render(
      <>
        <RefChip token={groceries} />
        <RefChip token={{ kind: 'meet', name: 'standup' }} />
      </>,
    );
    const list = await chip('List Groceries, 3 of 8 done');
    expect(list.querySelector('.kit-ref-chip-live')?.textContent).toBe('3 of 8');
    const meet = await chip(/Standup, Live now/);
    expect(meet.querySelector('.kit-ref-live-dot')).toBeTruthy();
  });

  it('updates when the server says something changed', async () => {
    const fake = setup();
    render(<RefChip token={groceries} />);
    await chip('List Groceries');
    fake.set(fakeItem('groceries', 'Weekly groceries'));
    const { invalidateRefs } = await import('@lib/refs/resolve');
    act(() => invalidateRefs('list'));
    expect(await chip('List Weekly groceries')).toBeTruthy();
  });

  it('RefText draws chips inside text, and keeps escapes as text', async () => {
    setup();
    const { container } = render(<RefText text={'Buy $$groceries and \\$$trip'} />);
    await chip('List Groceries');
    expect(container.textContent).toContain('and $$trip');
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});

describe('the peek', () => {
  it('opens on a press and closes on a second one or Escape', async () => {
    setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefHost />
      </>,
    );
    const button = await chip('List Groceries');
    fireEvent.click(button);
    expect(await screen.findByTestId('fake-peek')).toBeTruthy();
    expect(screen.getByTestId('fake-peek').dataset.compact).toBe('yes');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('link', { name: /Go to Lists/ }).getAttribute('href')).toBe('/lists?id=groceries');
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId('fake-peek')).toBeNull());
    fireEvent.click(button);
    await screen.findByTestId('fake-peek');
    fireEvent.keyDown(button, { key: 'Escape' });
    await waitFor(() => expect(peekState.value).toBeNull());
  });

  it('checks access again each time it opens', async () => {
    const fake = setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefHost />
      </>,
    );
    const button = await chip('List Groceries');
    const before = fake.calls.filter((call) => call.url === '/api/refs/resolve').length;
    fireEvent.click(button);
    await screen.findByTestId('fake-peek');
    await waitFor(() => expect(fake.calls.filter((call) => call.url === '/api/refs/resolve')).toHaveLength(before + 1));
  });

  it('opens after a hover pause, stays while the pointer is in the card, and goes after a grace period', async () => {
    setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefHost />
      </>,
    );
    const button = await chip('List Groceries');
    vi.useFakeTimers();
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_OPEN_MS - 20);
    });
    expect(peekState.value).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40);
    });
    expect(peekState.value?.pinned).toBe(false);
    // Into the card within the grace period: it stays.
    fireEvent.pointerLeave(button, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_GRACE_MS / 2);
    });
    const card = document.querySelector('.kit-ref-peek-card')!;
    fireEvent.pointerEnter(card, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_GRACE_MS * 2);
    });
    expect(peekState.value).not.toBeNull();
    fireEvent.pointerLeave(card, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_GRACE_MS + 10);
    });
    expect(peekState.value).toBeNull();
  });

  it('ignores a pointer that only passes over', async () => {
    setup();
    render(<RefChip token={groceries} />);
    const button = await chip('List Groceries');
    vi.useFakeTimers();
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fireEvent.pointerLeave(button, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_OPEN_MS * 2);
    });
    expect(peekState.value).toBeNull();
  });

  it('a press pins a hover peek; hovering another chip then leaves it', async () => {
    setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefChip token={trip} />
        <RefHost />
      </>,
    );
    const first = await chip('List Groceries');
    const second = await chip('List Trip packing');
    fireEvent.click(first);
    expect(peekState.value?.pinned).toBe(true);
    vi.useFakeTimers();
    fireEvent.pointerEnter(second, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_OPEN_MS * 2);
    });
    expect(peekState.value?.token.name).toBe('groceries');
  });

  it('slides to the next chip when one is already open', async () => {
    setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefChip token={trip} />
        <RefHost />
      </>,
    );
    const first = await chip('List Groceries');
    const second = await chip('List Trip packing');
    vi.useFakeTimers();
    fireEvent.pointerEnter(first, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_OPEN_MS + 10);
    });
    fireEvent.pointerLeave(first, { pointerType: 'mouse' });
    fireEvent.pointerEnter(second, { pointerType: 'mouse' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(peekState.value).toMatchObject({ token: { name: 'trip' }, slid: true });
  });

  it('a locked item says who can open it and asks for access', async () => {
    const fake = setup([fakeItem('groceries', 'Groceries', { state: 'hidden', canOpen: false, owner: 'Ravi' })]);
    render(
      <>
        <RefChip token={groceries} />
        <RefHost />
      </>,
    );
    fireEvent.click(await chip("List Groceries, you can't open it"));
    expect(await screen.findByText('Only Ravi can open this.')).toBeTruthy();
    expect(screen.queryByTestId('fake-peek')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ask for access' }));
    await waitFor(() => expect(fake.calls.some((call) => call.url === '/api/refs/access')).toBe(true));
    expect(fake.calls.find((call) => call.url === '/api/refs/access')?.body).toEqual({ kind: 'list', name: 'groceries' });
  });
});

describe('the large viewer', () => {
  it('opens from the peek with the kind’s view, and closes', async () => {
    setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefHost />
      </>,
    );
    fireEvent.click(await chip('List Groceries'));
    await screen.findByTestId('fake-peek');
    fireEvent.click(screen.getByRole('button', { name: 'Open large' }));
    expect(await screen.findByTestId('fake-view')).toBeTruthy();
    expect(viewerState.value?.item.name).toBe('groceries');
    expect(screen.getByRole('dialog', { name: 'Groceries' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(viewerState.value).toBeNull());
  });

  it('opens straight away with Shift+Enter on the chip', async () => {
    setup();
    render(
      <>
        <RefChip token={groceries} />
        <RefHost />
      </>,
    );
    fireEvent.keyDown(await chip('List Groceries'), { key: 'Enter', shiftKey: true });
    expect(await screen.findByTestId('fake-view')).toBeTruthy();
  });
});
