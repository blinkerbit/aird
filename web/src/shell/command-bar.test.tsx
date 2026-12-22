// The command bar's reference signs (docs/references-plan.md, "More features"
// 6): a sign or word at the start searches only that kind; Enter goes to it,
// or to its /r/ page when it can't be opened.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefOption } from '@contracts/refs';
import type { SectionManifest } from '@contracts/section';
import { fakeItem, fakeListKind, setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { readStored } from '@lib/storage';
import { RECENT_KEY } from '@lib/refs/frecency';
import { closeCommandBar, CommandBar, openCommandBar, refFilter } from './command-bar';
import { bindRouter, manifests, me } from './state';

const section = (id: string, path = `/${id}`): SectionManifest => ({ id, title: `${id}.title`, icon: 'file', plugin: null, nav: { order: 1, path: `/${id}` }, routes: [{ path, load: () => Promise.resolve({ default: () => null }) }] });

const LISTS: RefOption[] = [
  { kind: 'list', id: 'L1', name: 'groceries', title: 'Groceries' },
  { kind: 'list', id: 'L2', name: 'garden', title: 'Garden jobs' },
  { kind: 'list', id: 'L3', name: 'secret', title: 'Grown-ups only' },
];

let refs: FakeRefs | null = null;
let route = vi.fn();

beforeEach(() => {
  manifests.value = [section('lists'), section('refs', '/r/:word/:name+')];
  me.value = null;
  route = vi.fn();
  bindRouter(route);
  refs = setupFakeRefs({
    items: [fakeItem('groceries', 'Groceries'), fakeItem('garden', 'Garden jobs'), { kind: 'list', name: 'secret', state: 'hidden', canOpen: false, title: 'Grown-ups only' }],
    kinds: [fakeListKind(LISTS)],
  });
});

afterEach(() => {
  act(() => closeCommandBar());
  bindRouter(null);
  refs?.cleanup();
  refs = null;
});

describe('refFilter', () => {
  it('reads a sign or a word at the start, longest sign first', () => {
    expect(refFilter('@ben')).toEqual({ kind: 'person', query: 'ben' });
    expect(refFilter('@@design team')).toEqual({ kind: 'group', query: 'design team' });
    expect(refFilter('#holiday')).toEqual({ kind: 'tag', query: 'holiday' });
    expect(refFilter('$$gro')).toEqual({ kind: 'list', query: 'gro' });
    expect(refFilter('%%pizza')).toEqual({ kind: 'poll', query: 'pizza' });
    expect(refFilter('//stand up')).toEqual({ kind: 'meet', query: 'stand up' });
    expect(refFilter('>>invoice')).toEqual({ kind: 'mail', query: 'invoice' });
    expect(refFilter('!!budget')).toEqual({ kind: 'event', query: 'budget' });
    expect(refFilter('~/Docs')).toEqual({ kind: 'file', query: 'Docs' });
    expect(refFilter('  $$ weekly shop ')).toEqual({ kind: 'list', query: 'weekly shop' });
    expect(refFilter('$$')).toEqual({ kind: 'list', query: '' });
  });

  it('reads words, and a list’s lines after a slash', () => {
    expect(refFilter('list:gro')).toEqual({ kind: 'list', query: 'gro' });
    expect(refFilter('LIST: gro')).toEqual({ kind: 'list', query: 'gro' });
    expect(refFilter('meet:standup')).toEqual({ kind: 'meet', query: 'standup' });
    expect(refFilter('$$groceries/milk')).toEqual({ kind: 'line', list: 'groceries', query: 'milk' });
    expect(refFilter('line:groceries/')).toEqual({ kind: 'line', list: 'groceries', query: '' });
    expect(refFilter('tag:')).toEqual({ kind: 'tag', query: '' });
  });

  it('leaves ordinary searches alone', () => {
    expect(refFilter('quarterly plan')).toBeNull();
    expect(refFilter('from:ana')).toBeNull();
    expect(refFilter('ben@example.com')).toBeNull();
    expect(refFilter('$$$')).toBeNull();
    expect(refFilter('## heading')).toBeNull();
    expect(refFilter('file://server/share')).toBeNull();
    expect(refFilter('')).toBeNull();
  });
});

describe('the command bar with a sign', () => {
  it('shows only that kind, under its name, and Enter goes to it', async () => {
    render(<CommandBar />);
    act(() => openCommandBar('$$gr'));
    const list = await screen.findByRole('listbox');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2));
    expect(screen.getByText('List')).toBeTruthy();
    expect(screen.queryByText('Actions')).toBeNull();
    expect(list.textContent).toContain('Groceries');
    expect(list.textContent).toContain('Grown-ups only');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    await waitFor(() => expect(route).toHaveBeenCalledWith('/lists?id=groceries', undefined));
    // It counts as a use: it comes first next time.
    expect(JSON.stringify(readStored(RECENT_KEY))).toContain('list:L1');
  });

  it('goes to the /r/ page of one that can’t be opened, which says why', async () => {
    render(<CommandBar />);
    act(() => openCommandBar('list:grown'));
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    await waitFor(() => expect(route).toHaveBeenCalledWith('/r/list/secret', undefined));
  });

  it('shows the recent ones for the sign alone, and no match when nothing fits', async () => {
    render(<CommandBar />);
    act(() => openCommandBar('$$'));
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));
    fireEvent.input(screen.getByRole('combobox'), { target: { value: '$$zzz' } });
    expect(await screen.findByText('No matches')).toBeTruthy();
  });

  it('searches as before without a sign', async () => {
    render(<CommandBar />);
    act(() => openCommandBar('lists'));
    expect(await screen.findByText('Go to')).toBeTruthy();
    expect(screen.queryByText('Groceries')).toBeNull();
  });
});
