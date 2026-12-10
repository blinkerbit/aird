import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionDef } from '@contracts/actions';
import { registerActions, setLocation, setSelection } from '@actions';
import { createSelection } from '@kit/list';
import { t } from '@shell';
import { listSelection, mailView } from '../state/context';
import { readRoute } from '../state/route';
import { SelectionView } from './SelectionView';

const archive = vi.fn(() => Promise.resolve());
const ACTIONS: ActionDef[] = [
  { id: 'mail.archive', label: 'mail.action.archive', icon: 'archive', shortcut: 'e', group: 'organise', bulk: true, when: () => true, run: archive },
  { id: 'mail.delete', label: 'mail.action.delete', icon: 'trash', group: 'organise', bulk: true, danger: true, when: () => true, run: () => Promise.resolve() },
  { id: 'mail.reply', label: 'mail.action.reply', icon: 'reply', group: 'write', when: () => true, run: () => Promise.resolve() },
];

let unregister: () => void = () => undefined;

function select(keys: readonly string[], open: { account: string; id: string } | null = null) {
  const selection = createSelection('multi');
  selection.selectAll(keys);
  listSelection.value = selection;
  mailView.value = { route: readRoute({}), account: 'a1', folder: 'inbox', conversations: true, listed: keys, open, role: 'inbox', searching: false };
  setLocation('mail', '/mail');
  setSelection(keys.map((key) => ({ kind: 'mail.email', id: key.split('\n')[1] ?? '', accountId: 'a1' })));
  unregister = registerActions(ACTIONS);
  return selection;
}

afterEach(() => {
  unregister();
  listSelection.value = null;
  mailView.value = null;
  archive.mockClear();
});

describe('SelectionView', () => {
  it('shows what can be done to several ticked rows, as large buttons', () => {
    const selection = select(['a1\ne1', 'a1\ne2', 'a1\ne3']);
    render(
      <SelectionView>
        <p>Nothing open</p>
      </SelectionView>,
    );
    expect(screen.getByRole('heading', { name: t('mail.selection.title', { what: '3 conversations' }) })).toBeTruthy();
    expect(screen.queryByText('Nothing open')).toBeNull();
    const group = screen.getByRole('group', { name: t('mail.selection.actions') });
    // Bulk actions only: Reply is for one message.
    expect([...group.querySelectorAll('button')].map((button) => button.querySelector('.mail-selection-label')?.textContent)).toEqual([t('mail.action.archive'), t('mail.action.delete')]);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('mail.action.archive')) }));
    expect(archive).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: t('mail.bulk.clear') }));
    expect(selection.count.peek()).toBe(0);
  });

  it('shows the pane it wraps with fewer than two ticked, or with a message open', () => {
    select(['a1\ne1']);
    const { unmount } = render(
      <SelectionView>
        <p>Nothing open</p>
      </SelectionView>,
    );
    expect(screen.getByText('Nothing open')).toBeTruthy();
    unmount();
    unregister();
    select(['a1\ne1', 'a1\ne2'], { account: 'a1', id: 'e1' });
    render(
      <SelectionView>
        <p>Nothing open</p>
      </SelectionView>,
    );
    expect(screen.getByText('Nothing open')).toBeTruthy();
  });
});
