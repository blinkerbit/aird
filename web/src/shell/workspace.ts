// Tiles on a wide screen. A leaf is one section at one path. A split lays two
// children side by side (row) or one above the other (column). Phones keep a
// single screen; the tree stays put and comes back when the window is wide.
//
// The address bar is the focused tile. Moving focus replaces the address (no
// history entry); Back and Forward move within what the focused tile did, and
// an address that belongs elsewhere goes to the tile already showing it.
import { signal } from '@preact/signals';
import type { RouteDef } from '@contracts/section';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { readStored, removeStored, writeStored } from '@lib/storage';
import { bindWorkspace, commitAddress, routerScope, sectionAt, sections, wideWorkspace } from './state';

const KEY = 'shell.workspace';

export type Axis = 'row' | 'column';
export type Edge = 'left' | 'right' | 'top' | 'bottom' | 'center';

export interface Leaf {
  readonly kind: 'leaf';
  readonly id: string;
  readonly section: string;
  readonly path: string;
}

export interface Split {
  readonly kind: 'split';
  readonly id: string;
  readonly axis: Axis;
  readonly ratio: number;
  readonly a: TileNode;
  readonly b: TileNode;
}

export type TileNode = Leaf | Split;

export interface ResolvedPath {
  readonly load: RouteDef['load'];
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly section: string;
}

export const workspace = signal<TileNode | null>(null);
export const focusedTile = signal<string | null>(null);
/** The one tile shown alone for now (double-click on its bar). Not saved. */
export const maximised = signal<string | null>(null);
export { wideWorkspace };

let loaded = false;
let seq = 0;
let epoch = 0;
let undo: { readonly epoch: number; readonly tree: TileNode | null; readonly focused: string | null } | null = null;
/** Addresses we moved ourselves, which the router reports back: not Back or a link. */
let ownMoves: string[] = [];
/** The tile each open dialog was opened from. */
const dialogTiles = new WeakMap<Element, string>();

function bare(url: string): string {
  return url.split('#')[0] ?? url;
}

function idsOf(node: TileNode, into: Set<string> = new Set()): Set<string> {
  into.add(node.id);
  if (node.kind === 'split') {
    idsOf(node.a, into);
    idsOf(node.b, into);
  }
  return into;
}

function idNumber(id: string): number {
  const match = /^t([0-9a-z]+)$/.exec(id);
  if (!match?.[1]) return 0;
  const value = Number.parseInt(match[1], 36);
  return Number.isFinite(value) ? value : 0;
}

/** A tile id no tile on screen (or in a saved tree) uses. */
function nextId(): string {
  const taken = workspace.peek() ? idsOf(workspace.peek() as TileNode) : new Set<string>();
  let id = '';
  do {
    seq += 1;
    id = `t${seq.toString(36)}`;
  } while (taken.has(id));
  return id;
}

function bumpPast(tree: TileNode | null): void {
  if (!tree) return;
  for (const id of idsOf(tree)) seq = Math.max(seq, idNumber(id));
}

export function resetWorkspace(): void {
  loaded = true;
  seq = 0;
  epoch = 0;
  undo = null;
  ownMoves = [];
  workspace.value = null;
  focusedTile.value = null;
  maximised.value = null;
  wideWorkspace.value = false;
  removeStored(KEY);
}

function persist(): void {
  writeStored(KEY, { v: 1, tree: workspace.peek(), focused: focusedTile.peek() });
}

function invalidate(): void {
  epoch += 1;
  undo = null;
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  const parsed = parseSaved(readStored<unknown>(KEY));
  if (!parsed) return;
  bumpPast(parsed.tree);
  workspace.value = parsed.tree;
  focusedTile.value = parsed.focused;
}

/** Read the device's tree again (a reload). */
export function reloadSaved(): void {
  loaded = false;
  seq = 0;
  workspace.value = null;
  focusedTile.value = null;
  maximised.value = null;
  ensureLoaded();
}

export function axesOf(node: TileNode): readonly Axis[] {
  if (node.kind === 'leaf') return [];
  return [node.axis, ...axesOf(node.a), ...axesOf(node.b)];
}

export function leaves(node: TileNode): Leaf[] {
  if (node.kind === 'leaf') return [node];
  return [...leaves(node.a), ...leaves(node.b)];
}

export function findLeaf(node: TileNode, id: string): Leaf | null {
  if (node.kind === 'leaf') return node.id === id ? node : null;
  return findLeaf(node.a, id) ?? findLeaf(node.b, id);
}

export function firstLeaf(node: TileNode): Leaf {
  return node.kind === 'leaf' ? node : firstLeaf(node.a);
}

function siblingOf(node: TileNode, id: string): TileNode | null {
  if (node.kind === 'leaf') return null;
  if (node.a.kind === 'leaf' && node.a.id === id) return node.b;
  if (node.b.kind === 'leaf' && node.b.id === id) return node.a;
  return siblingOf(node.a, id) ?? siblingOf(node.b, id);
}

function removeLeaf(node: TileNode, id: string): TileNode | null {
  if (node.kind === 'leaf') return node.id === id ? null : node;
  const a = removeLeaf(node.a, id);
  const b = removeLeaf(node.b, id);
  if (a === node.a && b === node.b) return node;
  if (!a) return b;
  if (!b) return a;
  return { ...node, a, b };
}

function mapLeaves(node: TileNode, visit: (leaf: Leaf) => TileNode): TileNode {
  if (node.kind === 'leaf') return visit(node);
  return { ...node, a: mapLeaves(node.a, visit), b: mapLeaves(node.b, visit) };
}

export function splitLeaf(node: TileNode, id: string, edge: Exclude<Edge, 'center'>, leaf: Leaf): TileNode {
  return mapLeaves(node, (found) => {
    if (found.id !== id) return found;
    const axis: Axis = edge === 'left' || edge === 'right' ? 'row' : 'column';
    const before = edge === 'left' || edge === 'top';
    return { kind: 'split', id: nextId(), axis, ratio: 0.5, a: before ? leaf : found, b: before ? found : leaf };
  });
}

function replaceLeaf(node: TileNode, id: string, leaf: Leaf): TileNode {
  return mapLeaves(node, (found) => (found.id === id ? leaf : found));
}

function setLeaf(node: TileNode, id: string, section: string, path: string): TileNode {
  return mapLeaves(node, (found) => (found.id === id && (found.section !== section || found.path !== path) ? { ...found, section, path } : found));
}

function setRatio(node: TileNode, id: string, ratio: number): TileNode {
  if (node.kind === 'leaf') return node;
  if (node.id === id) return { ...node, ratio };
  return { ...node, a: setRatio(node.a, id, ratio), b: setRatio(node.b, id, ratio) };
}

/** Smallest a tile gets along a split: its bar stays visible. */
export const MIN_TILE_PX = 40;

/**
 * A split's ratio, kept so each side is at least a tile bar tall or wide.
 * `avail` is the split's length in pixels without the gutter (0 when unknown).
 */
export function clampRatio(ratio: number, avail = 0): number {
  if (Number.isNaN(ratio)) return 0.5;
  let edge = 0;
  if (avail > 2 * MIN_TILE_PX) edge = MIN_TILE_PX / avail;
  else if (avail > 0) edge = 0.5;
  return Math.min(1 - edge, Math.max(edge, ratio));
}

/** A pane narrower than this wraps its text badly and cuts off its buttons. */
export const COMFORT_PX = 288;

/** The width a tree asks for so that every pane in it is comfortable. */
function comfortWidth(node: TileNode, gap: number): number {
  if (node.kind === 'leaf') return COMFORT_PX;
  const a = comfortWidth(node.a, gap);
  const b = comfortWidth(node.b, gap);
  return node.axis === 'row' ? a + gap + b : Math.max(a, b);
}

/**
 * The ratio a split is drawn with. An even split (0.5, how every split starts)
 * gives way when half the width is too little for the panes on one side: that side
 * gets what it needs, or a fair share when nothing fits. A ratio set by hand stays.
 */
export function drawnRatio(split: Split, avail: number, gap: number): number {
  if (split.axis !== 'row' || split.ratio !== 0.5 || avail <= 0) return clampRatio(split.ratio, avail);
  const a = comfortWidth(split.a, gap);
  const b = comfortWidth(split.b, gap);
  if (a + b > avail) return clampRatio(a / (a + b), avail);
  return clampRatio(Math.max(a, Math.min(avail - b, avail / 2)) / avail, avail);
}

function moveLeaf(tree: TileNode, tileId: string, targetId: string, edge: Edge): TileNode {
  if (tileId === targetId) return tree;
  const leaf = findLeaf(tree, tileId);
  if (!leaf) return tree;
  const rest = removeLeaf(tree, tileId);
  if (!rest || !findLeaf(rest, targetId)) return tree;
  if (edge === 'center') return replaceLeaf(rest, targetId, leaf);
  return splitLeaf(rest, targetId, edge, leaf);
}

function sectionHome(id: string): string {
  const section = sections.value.find((item) => item.id === id);
  if (section?.nav?.path) return section.nav.path;
  const route = section?.routes[0]?.path ?? `/${id}`;
  const cut = route.indexOf('/:');
  return cut === -1 ? route : route.slice(0, cut);
}

function makeLeaf(section: string, path: string): Leaf {
  return { kind: 'leaf', id: nextId(), section, path };
}

function layout(tree: TileNode | null): void {
  invalidate();
  workspace.value = tree;
  if (maximised.peek() && (!tree || !findLeaf(tree, maximised.peek() as string))) maximised.value = null;
  persist();
}

export function splitUrl(url: string): { readonly pathname: string; readonly query: Readonly<Record<string, string>> } {
  const plain = bare(url);
  const at = plain.indexOf('?');
  const pathname = at === -1 ? plain : plain.slice(0, at);
  const search = at === -1 ? '' : plain.slice(at + 1);
  const query: Record<string, string> = {};
  if (search) {
    for (const part of search.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
      const value = decodeURIComponent((eq === -1 ? '' : part.slice(eq + 1)).replace(/\+/g, ' '));
      query[key] = value;
    }
  }
  return { pathname, query };
}

function takeParam(part: string, have: readonly string[], index: number, params: Record<string, string>): number | null {
  const name = part.slice(1).replace(/[*+?]$/, '');
  if (part.endsWith('*') || part.endsWith('+')) {
    const tail = have.slice(index).map(decodeURIComponent).join('/');
    if (part.endsWith('+') && !tail) return null;
    params[name] = tail;
    return have.length;
  }
  const value = have[index];
  if (value === undefined) return part.endsWith('?') ? index : null;
  params[name] = decodeURIComponent(value);
  return index + 1;
}

function matchPattern(pattern: string, pathname: string): Record<string, string> | null {
  const parts = pattern.split('/').filter(Boolean);
  const have = pathname.split('/').filter(Boolean);
  const params: Record<string, string> = {};
  let index = 0;
  for (const part of parts) {
    if (part === '*') return params;
    if (!part.startsWith(':')) {
      if (have[index] !== part) return null;
      index += 1;
      continue;
    }
    const next = takeParam(part, have, index, params);
    if (next === null) return null;
    index = next;
  }
  return index === have.length ? params : null;
}

function patternScore(pattern: string): number {
  const parts = pattern.split('/').filter(Boolean);
  return parts.filter((part) => !part.startsWith(':')).length * 100 + parts.length;
}

/** The section screen a tile path shows, or null when the path isn't one of ours. */
export function resolvePath(url: string): ResolvedPath | null {
  const { pathname, query } = splitUrl(url);
  let best: { readonly route: RouteDef; readonly params: Record<string, string>; readonly section: string; readonly score: number } | null = null;
  for (const section of sections.value) {
    for (const route of section.routes) {
      const params = matchPattern(route.path, pathname);
      if (!params) continue;
      const score = patternScore(route.path);
      if (!best || score > best.score) best = { route, params, section: section.id, score };
    }
  }
  return best ? { load: best.route.load, params: best.params, query, section: best.section } : null;
}

function pathOk(path: string, section: string): boolean {
  const plain = bare(path);
  if (!routerScope.value.test(plain)) return false;
  return sectionAt(plain)?.id === section;
}

function readLeaf(value: Record<string, unknown>): Leaf | null {
  const { id, section, path } = value;
  if (typeof id !== 'string' || !id || typeof section !== 'string' || typeof path !== 'string') return null;
  if (!pathOk(path, section)) return null;
  return { kind: 'leaf', id, section, path };
}

function readNode(value: unknown): TileNode | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  if (rec['kind'] === 'leaf') return readLeaf(rec);
  if (rec['kind'] !== 'split') return null;
  const { id, axis, ratio, a, b } = rec;
  if (typeof id !== 'string' || !id || (axis !== 'row' && axis !== 'column') || typeof ratio !== 'number') return null;
  if (!(ratio >= 0 && ratio <= 1)) return null;
  const left = readNode(a);
  const right = readNode(b);
  if (!left || !right) return null;
  return { kind: 'split', id, axis, ratio, a: left, b: right };
}

/** Gives every node after the first one with an id a fresh id (a hand-edited or older saved tree). */
function repairIds(tree: TileNode): TileNode {
  const seen = new Set<string>();
  let top = 0;
  const all: string[] = [];
  const collect = (node: TileNode) => {
    all.push(node.id);
    if (node.kind === 'split') {
      collect(node.a);
      collect(node.b);
    }
  };
  collect(tree);
  for (const id of all) top = Math.max(top, idNumber(id));
  const fresh = (): string => {
    let id = '';
    do {
      top += 1;
      id = `t${top.toString(36)}`;
    } while (all.includes(id) || seen.has(id));
    return id;
  };
  const visit = (node: TileNode): TileNode => {
    const id = seen.has(node.id) ? fresh() : node.id;
    seen.add(id);
    if (node.kind === 'leaf') return id === node.id ? node : { ...node, id };
    const a = visit(node.a);
    const b = visit(node.b);
    return id === node.id && a === node.a && b === node.b ? node : { ...node, id, a, b };
  };
  return visit(tree);
}

/** A saved tree, or null when it isn't one (the caller then opens the address). */
export function parseSaved(raw: unknown): { readonly tree: TileNode | null; readonly focused: string | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec['v'] !== 1) return null;
  if (rec['tree'] === null) return { tree: null, focused: null };
  const read = readNode(rec['tree']);
  if (!read) return null;
  const tree = repairIds(read);
  const focused = typeof rec['focused'] === 'string' && findLeaf(tree, rec['focused']) ? rec['focused'] : firstLeaf(tree).id;
  return { tree, focused };
}

function here(): string {
  return globalThis.location.pathname + globalThis.location.search;
}

/** We are about to move the address ourselves: the router's report of it is not a Back or a link. */
function expectOwnMove(url: string): void {
  const plain = bare(url);
  if (plain === here()) return;
  ownMoves.push(plain);
  if (ownMoves.length > 20) ownMoves.shift();
}

function takeOwnMove(plain: string): boolean {
  const at = ownMoves.indexOf(plain);
  if (at === -1) return false;
  ownMoves = ownMoves.slice(at + 1);
  return true;
}

/** Show this tile's page in the address bar without a history entry (focus moved). */
function showAddress(path: string): void {
  if (here() === bare(path)) return;
  expectOwnMove(path);
  commitAddress(path, true);
}

function focusedLeaf(tree: TileNode | null = workspace.peek()): Leaf | null {
  const id = focusedTile.peek();
  return tree && id ? findLeaf(tree, id) : null;
}

/** Makes this tile the focused one; `address`: the address bar follows (replaced). */
function setFocus(id: string, address: boolean): void {
  if (focusedTile.peek() !== id) focusedTile.value = id;
  if (maximised.peek() && maximised.peek() !== id) maximised.value = null;
  if (!address) return;
  const leaf = focusedLeaf();
  if (leaf) showAddress(leaf.path);
}

/**
 * Where a page from outside the tile goes (Back/Forward, a reload, a
 * notification): the tile already showing it, else the focused tile when it is
 * the same section, else a tile of that section, else a new tile.
 * Returns the tile, or null when the page isn't a section's.
 */
function routeIncoming(plain: string, address: boolean): string | null {
  const section = sectionAt(plain);
  if (!section) return null;
  const tree = workspace.peek();
  if (!tree) {
    const leaf = makeLeaf(section.id, plain);
    workspace.value = leaf;
    focusedTile.value = leaf.id;
    persist();
    return leaf.id;
  }
  const focused = focusedLeaf(tree);
  const all = leaves(tree);
  const showing = focused && bare(focused.path) === plain ? focused : all.find((leaf) => bare(leaf.path) === plain);
  if (showing) {
    setFocus(showing.id, address);
    persist();
    return showing.id;
  }
  const target = focused?.section === section.id ? focused : all.find((leaf) => leaf.section === section.id);
  if (target) {
    workspace.value = setLeaf(tree, target.id, section.id, plain);
    setFocus(target.id, address);
    persist();
    return target.id;
  }
  const leaf = makeLeaf(section.id, plain);
  layout(splitLeaf(tree, focused?.id ?? firstLeaf(tree).id, 'right', leaf));
  setFocus(leaf.id, address);
  persist();
  return leaf.id;
}

/** The address changed (Back, Forward, a reload, an old URL that moved). Other tiles stay. */
export function noteAddress(url: string): void {
  ensureLoaded();
  const plain = bare(url);
  if (takeOwnMove(plain)) return;
  if (!wideWorkspace.peek()) return;
  routeIncoming(plain, false);
}

/**
 * A page opened from outside any tile (a notification click, the service
 * worker): see routeIncoming. True when a tile took it; the address follows.
 */
export function openIncoming(url: string): boolean {
  ensureLoaded();
  if (!wideWorkspace.peek()) return false;
  const plain = bare(url);
  if (!routeIncoming(plain, false)) return false;
  if (here() !== plain) {
    expectOwnMove(plain);
    commitAddress(url, false);
  }
  return true;
}

function dialogOf(el: Element | null): Element | null {
  return el?.closest('dialog') ?? null;
}

/** The tile an action belongs to now: the one an open dialog came from, else the focused tile. */
export function currentTile(): string | null {
  const tree = workspace.peek();
  if (!tree || !wideWorkspace.peek()) return null;
  if (typeof document !== 'undefined') {
    const open = [...document.querySelectorAll('dialog[open]')];
    for (let i = open.length - 1; i >= 0; i -= 1) {
      const owner = dialogTiles.get(open[i] as Element);
      if (owner && findLeaf(tree, owner)) return owner;
    }
  }
  const id = focusedTile.peek();
  return id && findLeaf(tree, id) ? id : null;
}

/**
 * A navigation from inside a tile updates that tile (`tile`, captured when the
 * action started, else the current one). The address follows only when that
 * tile is the focused one.
 */
export function followInTile(local: string, tile: string | null = null): 'tile' | 'address' | 'browser' {
  ensureLoaded();
  if (!wideWorkspace.peek()) return 'browser';
  const plain = bare(local);
  const section = sectionAt(plain);
  if (!section) return 'browser';
  const tree = workspace.peek();
  const target = tree && tile && findLeaf(tree, tile) ? tile : currentTile();
  if (!tree || !target) {
    routeIncoming(plain, false);
    expectOwnMove(plain);
    return 'address';
  }
  const leaf = findLeaf(tree, target) as Leaf;
  const focused = target === focusedTile.peek();
  if (leaf.section !== section.id && focused) {
    // Another section's page: a tile of that section shows it, when there is one.
    const other = leaves(tree).find((item) => item.section === section.id);
    if (other) {
      workspace.value = setLeaf(tree, other.id, section.id, plain);
      setFocus(other.id, false);
      persist();
      expectOwnMove(plain);
      return 'address';
    }
  }
  workspace.value = setLeaf(tree, target, section.id, plain);
  persist();
  if (!focused) return 'tile';
  expectOwnMove(plain);
  return 'address';
}

function tileIdOf(target: EventTarget | null): string {
  const el = target instanceof Element ? target : null;
  if (!el || dialogOf(el)) return '';
  return el.closest('[data-tile]')?.getAttribute('data-tile') ?? '';
}

/** Controls on a tile's bar (close, menu) act on that tile without focusing it. */
function onTileControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-tile-control]') !== null;
}

/** Focus moved to an element (keyboard or click): its tile becomes the focused one. */
export function noteFocus(target: EventTarget | null): void {
  const el = target instanceof Element ? target : null;
  const dialog = dialogOf(el);
  if (dialog) {
    if (!dialogTiles.has(dialog)) {
      const owner = focusedTile.peek();
      if (owner) dialogTiles.set(dialog, owner);
      dialog.addEventListener('close', () => dialogTiles.delete(dialog), { once: true });
    }
    return;
  }
  if (onTileControl(target)) return;
  const id = tileIdOf(target);
  if (id) focusTile(id);
}

/** A press inside a tile (not on its bar's controls) focuses it. */
export function notePress(target: EventTarget | null): void {
  if (onTileControl(target)) return;
  const id = tileIdOf(target);
  if (id) focusTile(id);
}

export function focusTile(id: string): void {
  ensureLoaded();
  const tree = workspace.peek();
  if (!tree || !findLeaf(tree, id)) return;
  const changed = focusedTile.peek() !== id;
  setFocus(id, true);
  if (changed) persist();
}

/** A rail click focuses a tile of that section when one is already open. */
export function focusExisting(sectionId: string): boolean {
  ensureLoaded();
  const tree = workspace.peek();
  if (!wideWorkspace.peek() || !tree) return false;
  const current = focusedLeaf(tree);
  const leaf = current?.section === sectionId ? current : leaves(tree).find((item) => item.section === sectionId);
  if (!leaf) return false;
  focusTile(leaf.id);
  return true;
}

export function splitTile(id: string, edge: 'right' | 'bottom'): void {
  ensureLoaded();
  const tree = workspace.peek();
  if (!tree) return;
  const leaf = findLeaf(tree, id);
  if (!leaf) return;
  layout(splitLeaf(tree, id, edge, makeLeaf(leaf.section, sectionHome(leaf.section))));
}

export function duplicateTile(id: string): void {
  ensureLoaded();
  const tree = workspace.peek();
  if (!tree) return;
  const leaf = findLeaf(tree, id);
  if (!leaf) return;
  layout(splitLeaf(tree, id, 'right', { ...leaf, id: nextId() }));
}

export function dropOn(targetId: string, edge: Edge, payload: { readonly section: string; readonly tileId: string | null }): void {
  ensureLoaded();
  const tree = workspace.peek();
  if (!tree || !findLeaf(tree, targetId)) return;
  if (payload.tileId) {
    layout(moveLeaf(tree, payload.tileId, targetId, edge));
    return;
  }
  const leaf = makeLeaf(payload.section, sectionHome(payload.section));
  layout(edge === 'center' ? replaceLeaf(tree, targetId, leaf) : splitLeaf(tree, targetId, edge, leaf));
  if (focusedTile.peek() === targetId && edge === 'center') setFocus(leaf.id, true);
}

/** A section dropped on the empty workspace: it becomes the one tile. */
export function dropOnEmpty(section: string): void {
  ensureLoaded();
  if (workspace.peek()) return;
  const leaf = makeLeaf(section, sectionHome(section));
  layout(leaf);
  setFocus(leaf.id, true);
  persist();
}

/** `avail`: the split's length in pixels without its gutter, so neither side gets smaller than a tile bar. */
export function resizeSplit(id: string, ratio: number, save = true, avail = 0): void {
  ensureLoaded();
  const tree = workspace.peek();
  if (!tree) return;
  invalidate();
  workspace.value = setRatio(tree, id, clampRatio(ratio, avail));
  if (save) persist();
}

/** Show only this tile for now, or everything again when it already is. */
export function toggleMaximise(id: string): void {
  const tree = workspace.peek();
  if (!tree || !findLeaf(tree, id)) return;
  if (maximised.peek() === id) {
    maximised.value = null;
    return;
  }
  maximised.value = id;
  setFocus(id, true);
}

export function restoreTiles(): boolean {
  if (!maximised.peek()) return false;
  maximised.value = null;
  return true;
}

function focusLeft(focus: string | null, next: TileNode | null): string | null {
  if (!next) return null;
  if (focus && findLeaf(next, focus)) return focus;
  return firstLeaf(next).id;
}

export function closeTile(id: string): void {
  ensureLoaded();
  const tree = workspace.peek();
  if (!tree || !findLeaf(tree, id)) return;
  const snap = { epoch: epoch + 1, tree, focused: focusedTile.peek() };
  const sibling = siblingOf(tree, id);
  const next = removeLeaf(tree, id);
  const wasFocused = focusedTile.peek() === id;
  let focus = focusedTile.peek();
  if (wasFocused) focus = sibling ? firstLeaf(sibling).id : null;
  epoch += 1;
  undo = snap;
  workspace.value = next;
  if (maximised.peek() === id) maximised.value = null;
  focusedTile.value = focusLeft(focus, next);
  persist();
  if (wasFocused) {
    const leaf = focusedLeaf(next);
    if (leaf) showAddress(leaf.path);
  }
  toast({
    message: t('core.shell.workspace.closed'),
    undo: () => {
      undoClose();
    },
  });
}

export function undoClose(): boolean {
  if (!undo || undo.epoch !== epoch) return false;
  workspace.value = undo.tree;
  focusedTile.value = undo.focused;
  undo = null;
  persist();
  const leaf = focusedLeaf();
  if (leaf) showAddress(leaf.path);
  return true;
}

export function sectionOpen(id: string): boolean {
  const tree = workspace.value;
  if (!wideWorkspace.value || !tree) return false;
  return leaves(tree).some((leaf) => leaf.section === id);
}

/** Tiles on screen now: all of them, or the one shown alone. None on a phone. */
export function visibleLeaves(): readonly Leaf[] {
  const tree = workspace.value;
  if (!wideWorkspace.value || !tree) return [];
  const alone = maximised.value ? findLeaf(tree, maximised.value) : null;
  return alone ? [alone] : leaves(tree);
}

/** Conversations shown in any chat tile on screen. None on a phone, where one screen is open. */
export function conversationsOnScreen(): readonly string[] {
  const ids: string[] = [];
  for (const leaf of visibleLeaves()) {
    if (leaf.section !== 'chat') continue;
    const id = splitUrl(leaf.path).query['c'] ?? '';
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Hands navigation to the tiles. Called once at start-up. */
export function installWorkspace(): void {
  bindWorkspace({ follow: followInTile, focus: focusExisting, address: noteAddress, incoming: openIncoming, current: currentTile, sectionOpen, conversationsOnScreen });
}

/** Where each tile and gutter sits, in pixels from the workspace's start corner. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface GutterBox {
  readonly split: Split;
  readonly box: Box;
  /** The split's length without its gutter, for turning pixels into a ratio. */
  readonly avail: number;
  /** The ratio on screen, which an even split may differ from (drawnRatio). */
  readonly ratio: number;
  /** Where the split starts along its axis. */
  readonly start: number;
}

export function placeTiles(node: TileNode, box: Box, gap: number, tiles: Map<string, Box> = new Map(), gutters: GutterBox[] = []): { readonly tiles: Map<string, Box>; readonly gutters: GutterBox[] } {
  if (node.kind === 'leaf') {
    tiles.set(node.id, box);
    return { tiles, gutters };
  }
  const row = node.axis === 'row';
  const length = row ? box.w : box.h;
  const avail = Math.max(0, length - gap);
  const ratio = drawnRatio(node, avail, gap);
  const first = Math.round(ratio * avail);
  const second = avail - first;
  if (row) {
    placeTiles(node.a, { x: box.x, y: box.y, w: first, h: box.h }, gap, tiles, gutters);
    gutters.push({ split: node, box: { x: box.x + first, y: box.y, w: gap, h: box.h }, avail, ratio, start: box.x });
    placeTiles(node.b, { x: box.x + first + gap, y: box.y, w: second, h: box.h }, gap, tiles, gutters);
  } else {
    placeTiles(node.a, { x: box.x, y: box.y, w: box.w, h: first }, gap, tiles, gutters);
    gutters.push({ split: node, box: { x: box.x, y: box.y + first, w: box.w, h: gap }, avail, ratio, start: box.y });
    placeTiles(node.b, { x: box.x, y: box.y + first + gap, w: box.w, h: second }, gap, tiles, gutters);
  }
  return { tiles, gutters };
}
