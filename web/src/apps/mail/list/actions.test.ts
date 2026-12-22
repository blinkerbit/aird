// The list's own commands: the row menu's entries, Shift+J/K, refreshing and
// emptying folders.
import { signal } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import type { QueryView } from '@engine';
import { createSelection } from '@kit/list';
import { MAIL_ACTIONS } from '../actions';
import type { ListPlan } from '../data/list';
import type { MailboxSet } from '../data/mailboxes';
import type { Done } from '../data/mutate';
import { listSelection, mailView } from '../state/context';
import { ELSEWHERE } from '../state/elsewhere';
import { readRoute } from '../state/route';
import { emptiable, together } from './emptying';
import { ROW_MENU } from './ListPane';
import { onRefresh, refreshAll, refreshList } from './refresh';

afterEach(() => {
  listSelection.value = null;
  mailView.value = null;
  vi.useRealTimers();
});

describe('row menu', () => {
  it('offers only real Mail actions (and the other sections’ ones Mail offers), including the ones a row needs', () => {
    const ids = new Set<string>([...MAIL_ACTIONS.map((action) => action.id), ...ELSEWHERE]);
    const entries = ROW_MENU.filter((id): id is string => id !== null);
    expect(entries.filter((id) => !ids.has(id))).toEqual([]);
    expect(entries).toContain('lists.addTo');
    expect(entries).toEqual(
      expect.arrayContaining([
        'mail.editDraft',
        'mail.editAsNew',
        'mail.restore',
        'mail.deleteForever',
        'mail.copy',
        'mail.moveToAccount',
        'mail.copyToAccount',
        'mail.createEvent',
        'mail.copyLink',
        'mail.findFrom',
        'mail.reportPhishing',
        'mail.showOriginal',
      ]),
    );
    // Separators sit between groups, never at either end or twice in a row.
    expect(ROW_MENU[0]).not.toBeNull();
    expect(ROW_MENU.at(-1)).not.toBeNull();
    expect(ROW_MENU.some((id, at) => id === null && ROW_MENU[at + 1] === null)).toBe(false);
  });
});

describe('Shift+J and Shift+K', () => {
  const run = (id: string) => MAIL_ACTIONS.find((action) => action.id === id)?.run({} as ActionContext);

  it('tick the row under the cursor and reach out from it', async () => {
    const keys = ['a1\ne1', 'a1\ne2', 'a1\ne3', 'a1\ne4'];
    const selection = createSelection('multi');
    selection.setActive('a1\ne2');
    listSelection.value = selection;
    mailView.value = { route: readRoute({}), account: 'a1', folder: 'inbox', conversations: true, listed: keys, open: null, role: 'inbox', searching: false };
    await run('mail.selectNext');
    expect([...selection.selected.peek()]).toEqual(['a1\ne2', 'a1\ne3']);
    await run('mail.selectNext');
    expect(new Set(selection.selected.peek())).toEqual(new Set(['a1\ne2', 'a1\ne3', 'a1\ne4']));
    // Back up again: the range shrinks towards where it started.
    await run('mail.selectPrevious');
    await run('mail.selectPrevious');
    expect([...selection.selected.peek()]).toEqual(['a1\ne2']);
  });
});

describe('refreshing', () => {
  const query = (status: QueryView['status']) => {
    const view = signal({ ids: [], total: 0, status, stale: false, error: null, pending: 0 } as unknown as QueryView);
    return { view, refresh: vi.fn(), show: vi.fn(), close: vi.fn() };
  };

  it('asks every query and folder again, and settles once the answers are in', async () => {
    vi.useFakeTimers();
    const first = query('ready');
    const second = query('loading');
    const folders = { refresh: vi.fn() };
    let settled = false;
    void refreshAll([first, second], [folders]).then(() => {
      settled = true;
    });
    expect(first.refresh).toHaveBeenCalledTimes(1);
    expect(second.refresh).toHaveBeenCalledTimes(1);
    expect(folders.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);
    second.view.value = { ...second.view.peek(), status: 'ready' };
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
  });

  it('refreshes the list on screen, if there is one', async () => {
    expect(await refreshList()).toBe(false);
    const refresh = vi.fn(() => Promise.resolve());
    const stop = onRefresh(refresh);
    expect(await refreshList()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    stop();
    expect(await refreshList()).toBe(false);
  });
});

describe('emptying', () => {
  const box = (id: string, role: string | null, name: string) => ({ id, role, name });
  const sets = (withTrash: boolean): ReadonlyMap<string, MailboxSet> => {
    const boxes = [box('work', null, 'Work'), box('trash', 'trash', 'Trash'), box('junk', 'junk', 'Junk')].filter((item) => withTrash || item.role !== 'trash');
    const set = { account: 'a1', byId: new Map(boxes.map((item) => [item.id, item])), byRole: new Map(boxes.filter((item) => item.role).map((item) => [item.role, item])) };
    return new Map([['a1', set as unknown as MailboxSet]]);
  };
  const plan = (folder: string, role: string | null, searching = false): ListPlan => ({
    parts: [{ account: 'a1', folder, spec: { source: 'jmap', account: 'a1', type: 'Email' } }],
    byDate: true,
    title: folder,
    problems: [],
    searching,
    sections: [],
    role,
    account: 'a1',
    people: [],
  });

  it('empties an ordinary folder into Trash, but not Trash, Junk or search results', () => {
    expect(emptiable(plan('work', null), sets(true))).toEqual({ account: 'a1', folder: 'work', name: 'Work' });
    expect(emptiable(plan('trash', 'trash'), sets(true))).toBeNull();
    expect(emptiable(plan('junk', 'junk'), sets(true))).toBeNull();
    expect(emptiable(plan('work', null, true), sets(true))).toBeNull();
    // Without a Trash there is nowhere to put it.
    expect(emptiable(plan('work', null), sets(false))).toBeNull();
  });

  it('undoes several changes as one, newest first, while every part still can', async () => {
    const order: string[] = [];
    const done = (name: string, until?: number): Done => ({
      handles: [],
      count: 2,
      undo: () => {
        order.push(name);
        return Promise.resolve();
      },
      done: Promise.resolve([]),
      ...(until === undefined ? {} : { until }),
    });
    const all = together([done('trash', 2000), done('junk', 1000), done('other')]);
    expect(all.count).toBe(6);
    expect(all.until).toBe(1000);
    await all.undo();
    expect(order).toEqual(['other', 'junk', 'trash']);
  });
});
