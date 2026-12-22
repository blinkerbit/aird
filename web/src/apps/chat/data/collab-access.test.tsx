// A list or poll made in a chat starts private to the chat; in a group a toast
// says who it's shared with and offers to include people who join later.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Toaster, toast, toasts } from '@kit/toast';
import { conv, member } from '../test-fixtures';
import { quickList, quickPoll } from './collab';
import { findRef, setRefs } from './refs';
import { conversations } from './store';

/** Lets the toast the group gets (shown on the next turn) appear. */
const settle = () => new Promise<void>((done) => setTimeout(done, 0));

const http = vi.hoisted(() => ({ post: vi.fn(), patch: vi.fn() }));
vi.mock('@engine', async (original) => ({ ...(await original<Record<string, unknown>>()), getEngine: () => ({ http }) }));

const family = conv('g1', {
  kind: 'group',
  title: 'Family',
  // fay is still invited: she doesn't count.
  members: [member('ana'), member('ben'), member('cy'), member('dee'), member('eli'), member('fay', 0)],
});
const linked = { kind: 'list', id: 'l1', title: 'Groceries', access: 'chat', follow: false, group: true, canChange: true };

function toastWith(text: string): HTMLElement {
  const box = screen.getByText(text).closest('.kit-toast');
  if (!(box instanceof HTMLElement)) throw new Error(`no toast "${text}"`);
  return box;
}

describe('a list or poll made in a chat', () => {
  beforeEach(() => {
    http.post.mockReset();
    http.patch.mockReset();
    toasts.value = [];
    conversations.value = [family, conv('d1')];
  });

  it('in a group, says who has it and lets the group carry it when asked', async () => {
    http.post.mockResolvedValueOnce({ id: 'l1' }).mockResolvedValueOnce({ ref: linked });
    http.patch.mockResolvedValueOnce({ kind: 'list', id: 'l1', access: 'chat-live', follow: true, group: true, canChange: true, members: 5 });
    setRefs('g1', []);
    render(<Toaster />);
    await quickList('g1', 'Groceries');
    // What the composer shows as soon as the list is made: the group's toast takes its place.
    toast({ message: 'Shared in this chat.', tone: 'success' });
    await settle();
    expect(screen.queryByText('Shared in this chat.')).toBeNull();
    expect(http.post.mock.calls[0]).toEqual(['/api/lists', { title: 'Groceries', visibility: 'private' }]);
    expect(findRef('g1', 'list', 'l1')).toMatchObject({ access: 'chat' });
    const offer = toastWith('Shared with the 5 people here');
    fireEvent.click(within(offer).getByRole('button', { name: 'Include people who join later' }));
    await waitFor(() => expect(http.patch).toHaveBeenCalledWith('/api/chat/conversations/g1/refs/list/l1/access', { follow: true }));
    expect(await screen.findByText('People who join later can open it too.')).toBeTruthy();
    expect(findRef('g1', 'list', 'l1')).toMatchObject({ access: 'chat-live', follow: true });
    expect(screen.queryByText('Shared with the 5 people here')).toBeNull();
  });

  it('puts the access back and says so when the server refuses', async () => {
    http.post.mockResolvedValueOnce({ id: 'p1' }).mockResolvedValueOnce({ ref: { ...linked, kind: 'poll', id: 'p1', title: 'Lunch?' } });
    http.patch.mockRejectedValueOnce(new Error('forbidden'));
    setRefs('g1', []);
    render(<Toaster />);
    await quickPoll('g1', 'Lunch?', ['Yes', 'No']);
    await settle();
    expect(http.post.mock.calls[0]?.[1]).toMatchObject({ visibility: 'private' });
    fireEvent.click(within(toastWith('Shared with the 5 people here')).getByRole('button', { name: 'Include people who join later' }));
    expect(await screen.findByText("Couldn't change who can open it. Try again.")).toBeTruthy();
    expect(findRef('g1', 'poll', 'p1')).toMatchObject({ access: 'chat', follow: false });
  });

  it('offers nothing in a direct chat, or for an item that stays public', async () => {
    http.post
      .mockResolvedValueOnce({ id: 'l2' })
      .mockResolvedValueOnce({ ref: { kind: 'list', id: 'l2', access: 'chat', group: false, canChange: true } })
      .mockResolvedValueOnce({ id: 'l3' })
      .mockResolvedValueOnce({ ref: { kind: 'list', id: 'l3', access: 'public', group: true, canChange: true } });
    await quickList('d1', 'Gifts');
    await quickList('g1', 'Trip');
    await settle();
    expect(toasts.value).toEqual([]);
    expect(http.patch).not.toHaveBeenCalled();
  });
});
