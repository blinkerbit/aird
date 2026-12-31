import { act, fireEvent, render, screen } from '@testing-library/preact';
import type { SectionManifest } from '@contracts/section';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import { readStored, writeStored } from '@lib/storage';
import { sections as allSections } from './sections.generated';
import { bindRouter, manifests, me, navigate, openLink } from './state';
import { dragGesture } from './drag';
import { mailRefHref } from './drag-refs';
import { WorkspaceView } from './workspace-view';
import {
  axesOf,
  COMFORT_PX,
  clampRatio,
  closeTile,
  conversationsOnScreen,
  currentTile,
  dropOn,
  duplicateTile,
  findLeaf,
  firstLeaf,
  focusExisting,
  focusTile,
  focusedTile,
  followInTile,
  installWorkspace,
  leaves,
  maximised,
  noteAddress,
  parseSaved,
  placeTiles,
  reloadSaved,
  resetWorkspace,
  resizeSplit,
  resolvePath,
  splitTile,
  toggleMaximise,
  undoClose,
  wideWorkspace,
  workspace,
  type Leaf,
  type Split,
  type TileNode,
} from './workspace';

function asSplit(node: TileNode | null): Split {
  if (node?.kind === 'split') return node;
  throw new Error('split');
}

function tree(): TileNode {
  const now = workspace.value;
  if (!now) throw new Error('missing tree');
  return now;
}

const mail: Leaf = { kind: 'leaf', id: 'mail', section: 'mail', path: '/mail' };
const chatA: Leaf = { kind: 'leaf', id: 'a', section: 'chat', path: '/chat?c=one' };
const chatB: Leaf = { kind: 'leaf', id: 'b', section: 'chat', path: '/chat?c=two' };

/** A router like preact-iso's: moves the address and reports it back, as RouterBridge does. */
function fakeRouter() {
  const route = vi.fn((url: string, replace?: boolean) => {
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
    noteAddress(url);
  });
  bindRouter(route);
  return route;
}

/** Back or Forward to this address. */
function popTo(url: string): void {
  history.replaceState(null, '', url);
  noteAddress(url);
}

beforeEach(() => {
  resetWorkspace();
  installWorkspace();
  manifests.value = allSections;
  me.value = null;
  bindRouter(null);
  toasts.value = [];
  dragGesture.value = null;
  history.replaceState(null, '', '/mail');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workspace tree', () => {
  it('opens the address as one tile when nothing is saved, and keeps a saved tree', () => {
    wideWorkspace.value = true;
    noteAddress('/chat?c=one');
    const first = tree();
    expect(first.kind).toBe('leaf');
    if (first.kind !== 'leaf') return;
    expect(first.section).toBe('chat');
    expect(first.path).toBe('/chat?c=one');
    expect(focusedTile.value).toBe(first.id);

    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: mail, b: chatA };
    focusedTile.value = 'mail';
    noteAddress('/mail');
    wideWorkspace.value = true;
    reloadSaved();
    const names = leaves(tree()).map((leaf) => leaf.section);
    expect(names).toEqual(['mail', 'chat']);
    noteAddress('/chat?c=nine');
    expect(findLeaf(tree(), 'mail')?.path).toBe('/mail');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=nine');
    expect(focusedTile.value).toBe('a');
  });

  it('turns a saved tree that does not parse into the page in the address bar', () => {
    writeStored('shell.workspace', { v: 1, tree: { kind: 'leaf', id: 'x', section: 'nope', path: '/nope' }, focused: 'x' });
    expect(parseSaved(readStored('shell.workspace'))).toBeNull();
    wideWorkspace.value = true;
    reloadSaved();
    noteAddress('/mail');
    expect(workspace.value?.kind).toBe('leaf');
    if (workspace.value?.kind === 'leaf') expect(workspace.value.path).toBe('/mail');
  });

  it('never reuses a saved tile id after a reload, and repairs a saved tree with the same id twice', () => {
    writeStored('shell.workspace', {
      v: 1,
      tree: { kind: 'split', id: 't1', axis: 'row', ratio: 0.5, a: { ...mail, id: 't2' }, b: { ...chatA, id: 't3' } },
      focused: 't2',
    });
    wideWorkspace.value = true;
    reloadSaved();
    splitTile('t2', 'right');
    const all = leaves(tree()).map((leaf) => leaf.id);
    expect(all).toHaveLength(3);
    expect(new Set(all).size).toBe(3);
    const added = all.find((id) => id !== 't2' && id !== 't3');
    if (!added) throw new Error('missing tile');
    closeTile(added);
    expect(leaves(tree()).map((leaf) => leaf.id)).toEqual(['t2', 't3']);

    const twice = parseSaved({ v: 1, tree: { kind: 'split', id: 'x', axis: 'row', ratio: 0.5, a: { ...mail, id: 'x' }, b: { ...chatA, id: 'x' } }, focused: 'x' });
    if (!twice?.tree) throw new Error('missing tree');
    const ids = [twice.tree.id, ...leaves(twice.tree).map((leaf) => leaf.id)];
    expect(new Set(ids).size).toBe(3);
  });

  it('splits, stacks, resizes down to a tile bar and keeps two chats on different conversations', () => {
    workspace.value = chatA;
    focusedTile.value = 'a';
    splitTile('a', 'right');
    const row = asSplit(workspace.value);
    expect(axesOf(row)).toEqual(['row']);
    const side = leaves(row).find((leaf) => leaf.id !== 'a');
    if (!side) throw new Error('missing tile');
    splitTile(side.id, 'bottom');
    const nested = asSplit(workspace.value);
    expect(axesOf(nested)).toEqual(['row', 'column']);
    resizeSplit(nested.id, 0.7);
    expect(asSplit(workspace.value).ratio).toBeCloseTo(0.7);
    // 1000 px across: a side keeps 40 px (its bar), far less than the old 8 %.
    resizeSplit(nested.id, 0.01, true, 1000);
    expect(asSplit(workspace.value).ratio).toBeCloseTo(0.04);
    resizeSplit(nested.id, 0.99, true, 1000);
    expect(asSplit(workspace.value).ratio).toBeCloseTo(0.96);
    expect(clampRatio(0.3, 60)).toBe(0.5);

    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.4, a: chatA, b: chatB };
    const one = resolvePath('/chat?c=one');
    const two = resolvePath('/chat?c=two');
    expect(one?.section).toBe('chat');
    expect(two?.query['c']).toBe('two');
    expect(one?.load).toBe(two?.load);
    wideWorkspace.value = true;
    expect(conversationsOnScreen()).toEqual(['one', 'two']);
  });

  it('gives a closed tile’s space to its sibling, moves focus, and undo puts both back', () => {
    const route = vi.fn();
    bindRouter(route);
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.3, a: mail, b: { kind: 'split', id: 'inner', axis: 'column', ratio: 0.25, a: chatA, b: chatB } };
    focusedTile.value = 'mail';
    history.replaceState(null, '', '/mail');
    closeTile('mail');
    expect(workspace.value?.kind).toBe('split');
    if (workspace.value?.kind === 'split') expect(workspace.value.ratio).toBeCloseTo(0.25);
    expect(focusedTile.value).toBe('a');
    // Focus moving is not a page of its own: the address is replaced.
    expect(route).toHaveBeenCalledWith('/chat?c=one', true);
    const toast = toasts.value.find((item) => item.undo);
    toast?.undo?.();
    expect(findLeaf(tree(), 'mail')?.path).toBe('/mail');
    expect(focusedTile.value).toBe('mail');
    splitTile('a', 'right');
    expect(undoClose()).toBe(false);
  });

  it('leaves focus where it was when another tile closes, and the last tile shows the empty prompt', () => {
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: mail, b: chatA };
    focusedTile.value = 'a';
    history.replaceState(null, '', '/chat?c=one');
    closeTile('mail');
    expect(workspace.value).toEqual(chatA);
    expect(focusedTile.value).toBe('a');
    closeTile('a');
    expect(workspace.value).toBeNull();
  });

  it('duplicates a path, focuses an open section, and a drop adds another tile', () => {
    workspace.value = chatA;
    focusedTile.value = 'a';
    duplicateTile('a');
    const copies = leaves(tree());
    expect(copies).toHaveLength(2);
    expect(copies[0]?.path).toBe(copies[1]?.path);
    expect(copies[0]?.id).not.toBe(copies[1]?.id);

    wideWorkspace.value = true;
    expect(focusExisting('chat')).toBe(true);
    const focused = focusedTile.value;
    if (!focused) throw new Error('missing tile');
    expect(focused).toBe(firstLeaf(tree()).id);
    dropOn(focused, 'right', { section: 'lists', tileId: null });
    const open = leaves(tree());
    const moved = open.find((leaf) => leaf.section === 'chat');
    const list = open.find((leaf) => leaf.section === 'lists');
    if (!moved || !list) throw new Error('missing tile');
    dropOn(list.id, 'center', { section: 'chat', tileId: moved.id });
    expect(leaves(tree()).some((leaf) => leaf.section === 'lists')).toBe(false);
  });

  it('a background chat stays on screen for notifications, and a phone hides the tree without deleting it', () => {
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: mail, b: chatB };
    focusedTile.value = 'mail';
    wideWorkspace.value = true;
    expect(conversationsOnScreen()).toEqual(['two']);
    toggleMaximise('mail');
    expect(conversationsOnScreen()).toEqual([]);
    toggleMaximise('mail');
    wideWorkspace.value = false;
    expect(conversationsOnScreen()).toEqual([]);
    expect(workspace.value?.kind).toBe('split');
  });

  it('builds mail links to a list or a chat as full addresses', () => {
    expect(mailRefHref({ kind: 'list', id: 'l 1', slug: 'groceries', title: 'Groceries' })?.href).toBe(`${location.origin}/lists?id=l%201`);
    expect(mailRefHref({ kind: 'chat', id: 'c1', title: 'Ops', quote: '' })?.href).toBe(`${location.origin}/chat?c=c1`);
    expect(mailRefHref({ kind: 'section', section: 'chat', tileId: null })).toBeNull();
  });
});

describe('workspace addresses', () => {
  it('Back moves within the focused chat tile and never overwrites the other chat tile', () => {
    const route = fakeRouter();
    wideWorkspace.value = true;
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: chatA, b: chatB };
    focusedTile.value = 'a';
    history.replaceState(null, '', '/chat?c=one');
    focusTile('b');
    expect(route).toHaveBeenLastCalledWith('/chat?c=two', true);
    navigate('/chat?c=three');
    expect(route).toHaveBeenLastCalledWith('/chat?c=three', undefined);
    expect(findLeaf(tree(), 'b')?.path).toBe('/chat?c=three');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=one');

    popTo('/chat?c=two');
    expect(findLeaf(tree(), 'b')?.path).toBe('/chat?c=two');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=one');
    expect(focusedTile.value).toBe('b');

    // An older page that the other tile shows: focus goes there, nothing is overwritten.
    popTo('/chat?c=one');
    expect(focusedTile.value).toBe('a');
    expect(findLeaf(tree(), 'b')?.path).toBe('/chat?c=two');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=one');

    // Another section that no tile shows: a tile of its own, the chats stay.
    popTo('/lists');
    expect(leaves(tree()).map((leaf) => leaf.path)).toEqual(['/chat?c=one', '/lists', '/chat?c=two']);
    expect(findLeaf(tree(), focusedTile.value ?? '')?.section).toBe('lists');
  });

  it('routes a notification to the tile showing it, else the focused or another tile of its section, else a new tile', () => {
    const route = fakeRouter();
    wideWorkspace.value = true;
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: mail, b: { kind: 'split', id: 'chats', axis: 'column', ratio: 0.5, a: chatA, b: chatB } };
    focusedTile.value = 'mail';
    history.replaceState(null, '', '/mail');

    openLink('/chat?c=two');
    expect(focusedTile.value).toBe('b');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=one');
    expect(location.pathname + location.search).toBe('/chat?c=two');
    expect(route).toHaveBeenLastCalledWith('/chat?c=two', false);

    openLink('/chat?c=ten');
    expect(findLeaf(tree(), 'b')?.path).toBe('/chat?c=ten');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=one');

    focusTile('mail');
    openLink('/chat?c=nine');
    expect(focusedTile.value).toBe('a');
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=nine');
    expect(findLeaf(tree(), 'mail')?.path).toBe('/mail');

    openLink('/lists?id=x');
    expect(leaves(tree())).toHaveLength(4);
    expect(findLeaf(tree(), focusedTile.value ?? '')?.path).toBe('/lists?id=x');
    expect(location.pathname + location.search).toBe('/lists?id=x');
  });

  it('a page asked for after an await lands in the tile that asked, and the address stays with the focused tile', () => {
    const route = fakeRouter();
    wideWorkspace.value = true;
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: mail, b: chatA };
    focusedTile.value = 'a';
    history.replaceState(null, '', '/chat?c=one');
    const asked = currentTile();
    expect(asked).toBe('a');
    focusTile('mail');
    route.mockClear();
    navigate('/chat?c=nine', { tile: asked });
    expect(findLeaf(tree(), 'a')?.path).toBe('/chat?c=nine');
    expect(findLeaf(tree(), 'mail')?.path).toBe('/mail');
    expect(route).not.toHaveBeenCalled();
    expect(followInTile('/mail?folder=x')).toBe('address');
    expect(findLeaf(tree(), 'mail')?.path).toBe('/mail?folder=x');
    focusTile('a');
    expect(route).toHaveBeenLastCalledWith('/chat?c=nine', true);
  });
});

function testSections(load: Record<string, SectionManifest['routes'][number]['load']>): SectionManifest[] {
  return Object.entries(load).map(([id, fn]) => ({ id, title: 'core.shell.nav', icon: 'mail', plugin: null, nav: { order: 1, path: `/${id}` }, routes: [{ path: `/${id}`, load: fn }] }));
}

const mounts = { mail: 0, chat: 0 };

function counted(name: 'mail' | 'chat') {
  return function Counted() {
    useState(() => {
      mounts[name] += 1;
      return name;
    });
    return <p>{name} screen</p>;
  };
}

describe('workspace view', () => {
  it('names each tile distinctly from other tiles and its own screen', async () => {
    manifests.value = testSections({ mail: () => Promise.resolve({ default: () => <section aria-label="Sections"><p>Mail</p></section> }) });
    wideWorkspace.value = true;
    workspace.value = mail;
    focusedTile.value = 'mail';
    render(<WorkspaceView />);
    expect(await screen.findByRole('region', { name: 'Sections' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Sections tile 1' })).toBeTruthy();
    act(() => duplicateTile('mail'));
    expect(screen.getByRole('region', { name: 'Sections tile 1' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Sections tile 2' })).toBeTruthy();
  });

  it('lights tile edges for a section drag and only the composer for a reference', () => {
    manifests.value = testSections({ mail: () => Promise.resolve({ default: () => <p>Mail</p> }) });
    wideWorkspace.value = true;
    workspace.value = mail;
    focusedTile.value = 'mail';
    history.replaceState(null, '', '/mail');
    dragGesture.value = { kind: 'section', section: 'chat', tileId: null };
    render(<WorkspaceView />);
    expect(document.querySelector('.workspace-zone-left')).toBeTruthy();
    const center = document.querySelector('.workspace-zone-center');
    if (!center) throw new Error('missing zone');
    fireEvent.dragOver(center);
    expect(center.hasAttribute('data-hot')).toBe(true);
    fireEvent.dragLeave(center);
    expect(center.hasAttribute('data-hot')).toBe(false);
    act(() => {
      dragGesture.value = { kind: 'list', id: '1', slug: 'groceries', title: 'Groceries' };
    });
    expect(document.querySelector('.workspace-zone-left')).toBeNull();
    act(() => {
      dragGesture.value = null;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('Choose something from the side.')).toBeTruthy();
  });

  it('a section dropped on the empty workspace becomes a tile, and the highlight clears', async () => {
    manifests.value = testSections({ mail: () => Promise.resolve({ default: counted('mail') }), chat: () => Promise.resolve({ default: counted('chat') }) });
    wideWorkspace.value = true;
    render(<WorkspaceView />);
    act(() => {
      workspace.value = null;
      focusedTile.value = null;
      dragGesture.value = { kind: 'section', section: 'chat', tileId: null };
    });
    const empty = document.querySelector('.workspace-empty');
    if (!empty) throw new Error('missing empty prompt');
    fireEvent.dragOver(empty);
    expect(empty.hasAttribute('data-hot')).toBe(true);
    fireEvent.dragLeave(empty);
    expect(empty.hasAttribute('data-hot')).toBe(false);
    fireEvent.dragOver(empty);
    fireEvent.drop(empty);
    expect(workspace.value?.kind).toBe('leaf');
    if (workspace.value?.kind === 'leaf') expect(workspace.value.section).toBe('chat');
    expect(dragGesture.value).toBeNull();
    expect(await screen.findByText('chat screen')).toBeTruthy();
  });

  it('closing a background tile keeps the focus, and undo brings the tile back with the same focus', () => {
    manifests.value = testSections({ mail: () => Promise.resolve({ default: counted('mail') }), chat: () => Promise.resolve({ default: counted('chat') }) });
    wideWorkspace.value = true;
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: { ...mail }, b: { kind: 'leaf', id: 'c', section: 'chat', path: '/chat' } };
    focusedTile.value = 'c';
    history.replaceState(null, '', '/chat');
    render(<WorkspaceView />);
    const close = document.querySelector('[data-tile="mail"] button[aria-label="Close"]');
    if (!close) throw new Error('missing close');
    fireEvent.pointerDown(close);
    fireEvent.mouseDown(close);
    fireEvent.focusIn(close);
    fireEvent.click(close);
    expect(focusedTile.value).toBe('c');
    expect(findLeaf(tree(), 'mail')).toBeNull();
    act(() => {
      toasts.value.find((item) => item.undo)?.undo?.();
    });
    expect(findLeaf(tree(), 'mail')).toBeTruthy();
    expect(focusedTile.value).toBe('c');
    // A press inside a tile's screen does focus it.
    const body = document.querySelector('[data-tile="mail"] .workspace-tile-body');
    if (!body) throw new Error('missing tile');
    fireEvent.pointerDown(body);
    expect(focusedTile.value).toBe('mail');
  });

  it('keeps the other tiles’ screens mounted when a tile splits, moves or closes', async () => {
    mounts.mail = 0;
    mounts.chat = 0;
    manifests.value = testSections({ mail: () => Promise.resolve({ default: counted('mail') }), chat: () => Promise.resolve({ default: counted('chat') }) });
    wideWorkspace.value = true;
    workspace.value = { ...mail };
    focusedTile.value = 'mail';
    render(<WorkspaceView />);
    expect(await screen.findByText('mail screen')).toBeTruthy();
    expect(mounts.mail).toBe(1);
    act(() => dropOn('mail', 'right', { section: 'chat', tileId: null }));
    expect(await screen.findByText('chat screen')).toBeTruthy();
    expect(mounts.mail).toBe(1);
    const chat = leaves(tree()).find((leaf) => leaf.section === 'chat');
    if (!chat) throw new Error('missing tile');
    act(() => splitTile('mail', 'bottom'));
    await vi.waitFor(() => expect(mounts.mail).toBe(2));
    expect(mounts.chat).toBe(1);
    act(() => dropOn('mail', 'left', { section: 'chat', tileId: chat.id }));
    act(() => closeTile(leaves(tree()).find((leaf) => leaf.id !== 'mail' && leaf.id !== chat.id)?.id ?? ''));
    expect(mounts.chat).toBe(1);
    expect(mounts.mail).toBe(2);
    expect(screen.getAllByText('mail screen')).toHaveLength(1);
  });

  it('a crashing screen shows a card in its own tile, and a chunk that fails to load offers Retry', async () => {
    let fail = true;
    function Broken(): never {
      throw new Error('boom');
    }
    manifests.value = testSections({
      mail: () => Promise.resolve({ default: Broken }),
      chat: () => (fail ? Promise.reject(new Error('gone')) : Promise.resolve({ default: counted('chat') })),
      lists: () => Promise.resolve({ default: () => <p>lists screen</p> }),
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    wideWorkspace.value = true;
    workspace.value = {
      kind: 'split',
      id: 's',
      axis: 'row',
      ratio: 0.5,
      a: { ...mail },
      b: { kind: 'split', id: 'r', axis: 'column', ratio: 0.5, a: { kind: 'leaf', id: 'c', section: 'chat', path: '/chat' }, b: { kind: 'leaf', id: 'l', section: 'lists', path: '/lists' } },
    };
    focusedTile.value = 'l';
    render(<WorkspaceView />);
    expect(await screen.findByText('lists screen')).toBeTruthy();
    expect(await screen.findByText('Something went wrong in this tile.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload tile' })).toBeTruthy();
    expect(await screen.findByText("This tile didn't load.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('chat screen')).toBeTruthy();
  });

  it('shows one tile alone on a double-click of its bar until Escape, and the gutter answers the keyboard', () => {
    manifests.value = testSections({ mail: () => Promise.resolve({ default: counted('mail') }), chat: () => Promise.resolve({ default: counted('chat') }) });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 1006, bottom: 600, width: 1006, height: 600, toJSON: () => ({}) });
    wideWorkspace.value = true;
    workspace.value = { kind: 'split', id: 's', axis: 'row', ratio: 0.5, a: { ...mail }, b: { kind: 'leaf', id: 'c', section: 'chat', path: '/chat' } };
    focusedTile.value = 'c';
    render(<WorkspaceView />);
    const tileOf = (id: string) => document.querySelector<HTMLElement>(`[data-tile="${id}"]`);
    expect(tileOf('mail')?.style.width).toBe('500px');
    const bar = tileOf('mail')?.querySelector('.workspace-bar');
    if (!bar) throw new Error('missing bar');
    fireEvent.dblClick(bar);
    expect(maximised.value).toBe('mail');
    expect(focusedTile.value).toBe('mail');
    expect(tileOf('c')?.hidden).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(maximised.value).toBeNull();
    expect(tileOf('c')?.hidden).toBe(false);

    const gutter = screen.getByRole('separator', { name: 'Resize tiles' });
    expect(gutter.getAttribute('aria-valuenow')).toBe('50');
    expect(gutter.tabIndex).toBe(0);
    fireEvent.keyDown(gutter, { key: 'ArrowRight' });
    expect(asSplit(workspace.value).ratio).toBeCloseTo(0.55);
    expect(gutter.getAttribute('aria-valuenow')).toBe('55');
    fireEvent.keyDown(gutter, { key: 'Enter' });
    expect(asSplit(workspace.value).ratio).toBeCloseTo(0.5);
    fireEvent.keyDown(gutter, { key: 'ArrowLeft' });
    fireEvent.dblClick(gutter);
    expect(asSplit(workspace.value).ratio).toBeCloseTo(0.5);
  });
});

describe('pane widths', () => {
  const GAP = 6;
  const pane = (id: string): Leaf => ({ kind: 'leaf', id, section: 'chat', path: '/chat' });
  const beside = (a: TileNode, b: TileNode, ratio = 0.5): Split => ({ kind: 'split', id: `${a.id}|${b.id}`, axis: 'row', ratio, a, b });
  const above = (a: TileNode, b: TileNode): Split => ({ kind: 'split', id: `${a.id}/${b.id}`, axis: 'column', ratio: 0.5, a, b });
  const widths = (node: TileNode, total: number) => {
    const { tiles } = placeTiles(node, { x: 0, y: 0, w: total, h: 800 }, GAP);
    return leaves(node).map((leaf) => tiles.get(leaf.id)?.w ?? 0);
  };
  const [a, b, c, d] = [pane('a'), pane('b'), pane('c'), pane('d')] as const;

  it('gives four panes room on a 1280px screen, however they were split', () => {
    for (const node of [beside(a, beside(b, beside(c, d))), beside(beside(beside(a, b), c), d), beside(beside(a, b), beside(c, d)), beside(a, beside(beside(b, c), d))]) {
      const got = widths(node, 1200);
      expect(Math.min(...got)).toBeGreaterThanOrEqual(COMFORT_PX);
      expect(got.reduce((sum, w) => sum + w, 0)).toBe(1200 - 3 * GAP);
    }
  });

  it('keeps an even split even while both sides have room', () => {
    expect(widths(beside(a, b), 1006)).toEqual([500, 500]);
    expect(widths(beside(a, beside(b, c)), 1806)).toEqual([900, 447, 447]);
  });

  it('shares the width fairly when the panes do not all fit', () => {
    const got = widths(beside(a, beside(b, c)), 612);
    expect(Math.max(...got) - Math.min(...got)).toBeLessThanOrEqual(3);
  });

  it('counts panes stacked on each other once', () => {
    expect(widths(beside(a, above(b, c)), 606)).toEqual([300, 300, 300]);
  });

  it('leaves a width set by hand alone', () => {
    expect(widths(beside(a, b, 0.1), 1006)).toEqual([100, 900]);
  });

  it('tells the resize handle the width on screen', () => {
    const { gutters } = placeTiles(beside(a, beside(b, beside(c, d))), { x: 0, y: 0, w: 1200, h: 800 }, GAP);
    const outer = gutters.find((gutter) => gutter.split.a.id === 'a');
    expect(Math.round((outer?.ratio ?? 0) * (outer?.avail ?? 0))).toBe(outer?.box.x);
    expect(outer?.ratio).toBeLessThan(0.5);
  });
});
