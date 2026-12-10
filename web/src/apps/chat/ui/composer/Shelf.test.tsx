// The lists and polls linked to a conversation, above the composer.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@kit/dialog';
import { navigate } from '@shell';
import { chatApi } from '../../data/api';
import { CollabShelf } from './Shelf';

vi.mock('../../data/api', () => ({ chatApi: { refs: vi.fn(), removeRefs: vi.fn() } }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  navigate: vi.fn(),
  useMe: () => ({ plugins: { lists: true, polls: true } }),
}));

describe('CollabShelf', () => {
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
    const shelf = await screen.findByRole('list', { name: 'Lists and polls in this chat' });
    expect(within(shelf).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Groceries', 'Lunch']);
    fireEvent.click(within(shelf).getByRole('button', { name: 'Groceries' }));
    expect(navigate).toHaveBeenCalledWith('/lists?id=l1');
    fireEvent.click(within(shelf).getByRole('button', { name: 'Remove Lunch from this chat' }));
    const ask = await screen.findByRole('heading', { name: 'Remove from this chat?' });
    fireEvent.click(within(ask.closest('dialog') as HTMLElement).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(chatApi.removeRefs).toHaveBeenCalledWith('c1', [{ kind: 'poll', id: 'p1' }]));
    await waitFor(() => expect(within(shelf).getAllByRole('listitem')).toHaveLength(1));
  });
});
