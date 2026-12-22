// The lists and polls linked to a conversation, and the emails, events and
// files pinned to it, above the composer.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import { navigate } from '@shell';
import { chatApi } from '../../data/api';
import type { ChatRef } from '../../data/types';
import { setupFakeRefs } from '@kit/ref/testing';
import { CollabShelf, pinKinds } from './Shelf';

vi.mock('../../data/api', () => ({ chatApi: { refs: vi.fn(), removeRefs: vi.fn(), setRefAccess: vi.fn(), addPin: vi.fn() } }));

const SEALED_LIST = `e2e1.1.${'A'.repeat(16)}.${'L'.repeat(40)}`;
const SEALED_POLL = `e2e1.1.${'A'.repeat(16)}.${'P'.repeat(40)}`;
/** What this device opens: list titles in list:<id>, poll questions in poll:<id>. */
const opened = new Map([
  [`list:l9|title|${SEALED_LIST}`, 'Kiwi trip plans'],
  [`poll:p9|question|${SEALED_POLL}`, 'Which dessert?'],
]);
vi.mock('@lib/e2ee', async () => {
  const { signal } = await import('@preact/signals');
  return {
    e2ee: { state: signal('on'), me: signal(null), deviceId: signal('dev') },
    space: (id: string) => ({
      id,
      open: (field: string, sealed: string) => {
        const text = opened.get(`${id}|${field}|${sealed}`);
        return text === undefined ? Promise.reject(new Error('no_key')) : Promise.resolve(text);
      },
    }),
    openSafe: async (handle: { open(field: string, sealed: string): Promise<string> }, field: string, value: string) => {
      try {
        return await handle.open(field, value);
      } catch {
        return '🔒';
      }
    },
    search: { put: () => Promise.resolve() },
  };
});
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  navigate: vi.fn(),
  useMe: () => ({ plugins: { lists: true, polls: true } }),
}));

function shelf(convId: string, refs: ChatRef[]) {
  vi.mocked(chatApi.refs).mockResolvedValue({ refs });
  render(
    <>
      <CollabShelf convId={convId} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return screen.findByRole('list', { name: 'Pinned in this chat' });
}

/** The shelf's chips (not its Pin button). */
function items(list: HTMLElement): HTMLElement[] {
  return within(list).getAllByRole('listitem').filter((item) => item.classList.contains('chat-shelf-item'));
}

/** The icon a chip's access mark shows. */
function accessIcon(chip: HTMLElement): string | null {
  return chip.querySelector('[data-access] svg')?.getAttribute('data-icon') ?? null;
}

const family = { group: true, canChange: true } as const;

describe('CollabShelf', () => {
  beforeEach(() => {
    toasts.value = [];
  });

  it("shows the chat's active lists and polls, opens one, and unlinks one after asking", async () => {
    vi.mocked(chatApi.refs).mockResolvedValue({
      refs: [
        { kind: 'list', id: 'l1', title: 'Groceries', active: true },
        { kind: 'poll', id: 'p1', title: 'Lunch' },
        { kind: 'poll', id: 'p2', title: 'Old', active: false },
        { kind: 'meet', id: 'k1', title: 'Standup' },
      ],
    });
    vi.mocked(chatApi.removeRefs).mockResolvedValue({ ok: true });
    render(
      <>
        <CollabShelf convId="c1" />
        <DialogHost />
      </>,
    );
    const shelf = await screen.findByRole('list', { name: 'Pinned in this chat' });
    expect(items(shelf).map((item) => item.textContent)).toEqual(['Groceries', 'Lunch']);
    fireEvent.click(within(shelf).getByRole('button', { name: 'Groceries' }));
    expect(navigate).toHaveBeenCalledWith('/lists?id=l1');
    fireEvent.click(within(shelf).getByRole('button', { name: 'Remove Lunch from this chat' }));
    const ask = await screen.findByRole('heading', { name: 'Remove from this chat?' });
    fireEvent.click(within(ask.closest('dialog') as HTMLElement).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(chatApi.removeRefs).toHaveBeenCalledWith('c1', [{ kind: 'poll', id: 'p1' }]));
    await waitFor(() => expect(items(shelf)).toHaveLength(1));
  });

  it('shows end-to-end lists and polls by their titles opened here, never as stored', async () => {
    const list = await shelf('c9', [
      { kind: 'list', id: 'l9', title: SEALED_LIST, active: true },
      { kind: 'poll', id: 'p9', title: SEALED_POLL },
    ]);
    await waitFor(() => expect(items(list).map((item) => item.textContent)).toEqual(['Kiwi trip plans', 'Which dessert?']));
    expect(within(list).getByRole('button', { name: 'Remove Kiwi trip plans from this chat' })).toBeTruthy();
    expect(list.textContent).not.toContain('e2e1.');
  });

  it('marks each chip with who can open it, and says so where it can’t be changed', async () => {
    const list = await shelf('c2', [
      { kind: 'list', id: 'l1', title: 'Groceries', access: 'chat', group: true, canChange: false },
      { kind: 'list', id: 'l2', title: 'Gifts', access: 'people', group: true, canChange: false },
      { kind: 'poll', id: 'p1', title: 'Lunch', access: 'chat-live', follow: true, group: true, canChange: false },
      { kind: 'list', id: 'l3', title: 'Recipes', access: 'public', group: true, canChange: false },
      { kind: 'list', id: 'l4', title: 'Chores', access: 'chat', group: false, canChange: true },
      { kind: 'list', id: 'l5', title: 'Before' },
    ]);
    const chips = items(list);
    expect(chips.map(accessIcon)).toEqual(['lock', 'lock', 'users', 'globe', 'lock', null]);
    expect(chips.map((chip) => chip.textContent)).toEqual(['Groceries', 'Gifts', 'Lunch', 'Recipes', 'Chores', 'Before']);
    expect(within(list).getByRole('img', { name: 'Who can open Groceries: People in this chat' })).toBeTruthy();
    expect(within(list).getByRole('img', { name: 'Who can open Gifts: Shared with particular people' })).toBeTruthy();
    expect(within(list).getByRole('img', { name: 'Who can open Lunch: Everyone in this group, now and later' })).toBeTruthy();
    expect(within(list).getByRole('img', { name: 'Who can open Recipes: Anyone in Aird with the link' })).toBeTruthy();
    // A direct chat has no switch: nothing to open.
    expect(within(list).getByRole('img', { name: 'Who can open Chores: People in this chat' })).toBeTruthy();
    expect(within(list).queryByRole('button', { name: /^Who can open/ })).toBeNull();
    // Opening the item and its × are as before.
    fireEvent.click(within(list).getByRole('button', { name: 'Recipes' }));
    expect(navigate).toHaveBeenCalledWith('/lists?id=l3');
    expect(within(list).getByRole('button', { name: 'Remove Recipes from this chat' })).toBeTruthy();
  });

  it('lets the group carry the access from the popover, and puts it back when refused', async () => {
    const list = await shelf('c3', [{ kind: 'list', id: 'l1', title: 'Groceries', access: 'chat', follow: false, ...family }]);
    vi.mocked(chatApi.setRefAccess)
      .mockResolvedValueOnce({ kind: 'list', id: 'l1', access: 'chat-live', follow: true, group: true, canChange: true, members: 5 })
      .mockRejectedValueOnce(new Error('forbidden'));
    const mark = within(list).getByRole('button', { name: 'Who can open Groceries: People in this chat' });
    expect(mark.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(mark);
    const pop = await screen.findByRole('dialog', { name: 'Who can open Groceries' });
    expect(mark.getAttribute('aria-expanded')).toBe('true');
    expect(within(pop).getByText('People who leave lose access, unless they were invited on their own.')).toBeTruthy();
    const toggle = within(pop).getByRole('switch', { name: /Include people who join later/ });
    expect((toggle as HTMLInputElement).checked).toBe(false);

    fireEvent.click(toggle);
    // Shown before the server answers.
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(accessIcon(items(list)[0]!)).toBe('users');
    expect(chatApi.setRefAccess).toHaveBeenCalledWith('c3', 'list', 'l1', { follow: true });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    expect(within(pop).getByText('Everyone in this group, now and later')).toBeTruthy();
    expect(within(list).getByRole('button', { name: 'Who can open Groceries: Everyone in this group, now and later' })).toBe(mark);

    fireEvent.click(toggle);
    expect(chatApi.setRefAccess).toHaveBeenLastCalledWith('c3', 'list', 'l1', { follow: false });
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toEqual(["Couldn't change who can open it. Try again."]));
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(accessIcon(items(list)[0]!)).toBe('users');
  });

  it('makes a public item open only to the chat', async () => {
    const list = await shelf('c4', [{ kind: 'poll', id: 'p1', title: 'Lunch', access: 'public', follow: false, ...family }]);
    vi.mocked(chatApi.setRefAccess).mockResolvedValueOnce({ kind: 'poll', id: 'p1', access: 'chat', follow: false, group: true, canChange: true, members: 5 });
    fireEvent.click(within(list).getByRole('button', { name: 'Who can open Lunch: Anyone in Aird with the link' }));
    const pop = await screen.findByRole('dialog', { name: 'Who can open Lunch' });
    expect(within(pop).queryByRole('switch')).toBeNull();
    fireEvent.click(within(pop).getByRole('button', { name: 'Only people in this chat' }));
    expect(chatApi.setRefAccess).toHaveBeenCalledWith('c4', 'poll', 'p1', { chatOnly: true });
    await waitFor(() => expect(accessIcon(items(list)[0]!)).toBe('lock'));
    // Now private to a group: the switch shows in its place.
    expect(await within(pop).findByRole('switch', { name: /Include people who join later/ })).toBeTruthy();
  });

  it('shows pinned emails, events and files as chips, unpins after asking, and pins more from the picker', async () => {
    const refs = setupFakeRefs({ user: 'ana', items: [{ kind: 'file', name: 'plan-ab12', state: 'ok', canOpen: true, title: 'Plan.pdf' }] });
    try {
      vi.mocked(chatApi.refs).mockResolvedValue({
        refs: [{ kind: 'list', id: 'l1', title: 'Groceries' }],
        pins: [{ kind: 'file', id: 'plan-ab12', name: 'plan-ab12', ref_token: '~/plan-ab12', title: 'Plan.pdf', state: 'ok', canOpen: true, mine: true }],
      });
      vi.mocked(chatApi.removeRefs).mockResolvedValue({ ok: true });
      render(
        <>
          <CollabShelf convId="c5" />
          <DialogHost />
        </>,
      );
      const list = await screen.findByRole('list', { name: 'Pinned in this chat' });
      await waitFor(() => expect(items(list).map((item) => item.textContent)).toEqual(['Groceries', 'Plan.pdf']));
      expect(list.querySelector('.chat-shelf-pin .kit-ref-chip[data-kind="file"]')).toBeTruthy();
      // Pin opens the picker; pressed while it's open.
      const pin = within(list).getByRole('button', { name: 'Pin to this chat' });
      fireEvent.click(pin);
      expect(await screen.findByRole('dialog', { name: 'Insert a reference' })).toBeTruthy();
      expect(pin.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(pin);
      await waitFor(() => expect(pin.getAttribute('aria-pressed')).toBe('false'));
      // × asks, then takes it off this chat only.
      fireEvent.click(within(list).getByRole('button', { name: 'Unpin Plan.pdf from this chat' }));
      const ask = await screen.findByRole('heading', { name: 'Unpin from this chat?' });
      fireEvent.click(within(ask.closest('dialog') as HTMLElement).getByRole('button', { name: 'Unpin' }));
      await waitFor(() => expect(chatApi.removeRefs).toHaveBeenCalledWith('c5', [{ kind: 'file', id: 'plan-ab12' }]));
      await waitFor(() => expect(items(list).map((item) => item.textContent)).toEqual(['Groceries']));
    } finally {
      refs.cleanup();
    }
  });

  it('offers what can be pinned: sections that are on, and always emails, events and files', () => {
    expect(pinKinds({ lists: true, polls: false, meet: true })).toEqual(['list', 'meet', 'mail', 'event', 'file']);
    expect(pinKinds({})).toEqual(['mail', 'event', 'file']);
  });
});
