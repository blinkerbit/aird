// What the shell knows: the page it was served with, who is signed in, which
// sections exist and which of them the person may use, and where things are.
import { computed, signal } from '@preact/signals';
import { createContext, type ComponentChildren } from 'preact';
import { useContext } from 'preact/hooks';
import type { SectionManifest } from '@contracts/section';
import type { Me } from '@contracts/wire.generated';
import { readSite } from '@lib/site';
import type { Http } from '@engine';
import { sections as allSections } from './sections.generated';

/**
 * What the server put on the shell page:
 *   <div id="app" data-user="ana" data-worker="/static/app/worker-HASH.js" data-build="…"
 *        data-workers='{"mail-io":"/static/app/worker-mail-io-HASH.js"}' data-site="https://example.com">
 *   <html data-staging>  (staging servers only)
 */
export interface Boot {
  readonly user: string | null;
  /** The engine worker. */
  readonly workerUrl: string | null;
  /** Section workers by name (web/src/apps/<id>/workers/<name>.worker.ts); see workerUrl() in '@shell'. */
  readonly workers: ReadonlyMap<string, string>;
  readonly build: string;
  readonly staging: boolean;
  /** The server's public address (AIRD_PUBLIC_BASE_URL's origin), '' when it has none; see siteOrigin() in '@lib/site'. */
  readonly site: string;
}

/** data-workers: a JSON object of name → URL. Anything else counts as none. */
function readWorkers(json: string | undefined): ReadonlyMap<string, string> {
  if (!json) return new Map();
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(Object.entries(parsed).filter((pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1].startsWith('/')));
  } catch {
    return new Map();
  }
}

export function readBoot(root: HTMLElement | null = document.getElementById('app')): Boot {
  const data = root?.dataset ?? {};
  return {
    user: data.user || null,
    workerUrl: data.worker || null,
    workers: readWorkers(data.workers),
    build: data.build ?? '',
    staging: document.documentElement.hasAttribute('data-staging'),
    site: readSite(data.site),
  };
}

export const boot = signal<Boot>({ user: null, workerUrl: null, workers: new Map(), build: '', staging: false, site: '' });

/** Who is signed in (GET /api/me); null until it has loaded. */
export const me = signal<Me | null>(null);

/** Settles once GET /api/me has answered: who is signed in, or null when it failed (or never ran). */
let meAnswered: Promise<Me | null> = Promise.resolve(null);

export function loadMe(http: Http): Promise<Me> {
  const pending = http.get<Me>('/api/me').then((who) => {
    me.value = who;
    return who;
  });
  meAnswered = pending.then(
    (who) => who,
    () => null,
  );
  return pending;
}

/** Every section's manifest (generated from web/src/apps; tests swap in their own). */
export const manifests = signal<readonly SectionManifest[]>(allSections);

/** Sections this server has (staging-only ones only on staging). */
export const sections = computed(() => manifests.value.filter((section) => boot.value.staging || !section.staging));

/** Whether the person may use the section (its plugin and flag are on for them). Unknown until /api/me: yes. */
export function mayUse(section: SectionManifest, who: Me | null = me.value): boolean {
  if (!who) return true;
  if (section.flag && who.flags[section.flag] === false) return false;
  return !section.plugin || who.plugins[section.plugin] !== false;
}

/**
 * The section with this id if the person may use it, once /api/me has said
 * which plugins they have. Actions load another section's actions through it.
 */
export async function usableSection(id: string): Promise<SectionManifest | undefined> {
  const who = me.value ?? (await meAnswered);
  return sections.value.find((section) => section.id === id && mayUse(section, who));
}

/** First path segments a section's routes use: '/mail/:id' → 'mail'. */
function segments(section: SectionManifest): string[] {
  return [...new Set(section.routes.map((route) => route.path.split('/')[1] ?? '').filter((part) => part && !part.startsWith(':') && part !== '*'))];
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Paths this app shows itself; links elsewhere load the page from the server. */
export const routerScope = computed(() => {
  const parts = sections.value.filter((section) => mayUse(section)).flatMap(segments);
  // Matches nothing when the person may use no section.
  return parts.length ? new RegExp(`^/(?:${parts.map(escape).join('|')})(?:[/?#]|$)`) : /^(?!)/;
});

export function sectionAt(path: string): SectionManifest | null {
  const first = path.split(/[/?#]/)[1] ?? '';
  return sections.value.find((section) => segments(section).includes(first)) ?? null;
}

/** Whether /api/me has said the section's flag is on (a section without a flag: yes). */
export function flagOn(section: SectionManifest, who: Me | null = me.value): boolean {
  return !section.flag || who?.flags[section.flag] === true;
}

/** The route an old URL (a bookmark, a link in an email) now lives at, if it moved. */
export function movedTo(url: string): string | null {
  for (const section of sections.value) {
    // A flagged section's old URLs (the Planner's /lists and /polls) move only once its flag is known to be on.
    if (!flagOn(section)) continue;
    for (const legacy of section.legacyUrls ?? []) {
      legacy.match.lastIndex = 0;
      const match = legacy.match.exec(url);
      if (match) return legacy.to(match);
    }
  }
  return null;
}

/** The current location, kept by the router. */
export const location$ = signal({ path: '/', url: '/' });

let routeTo: ((url: string, replace?: boolean) => void) | null = null;

/** The router hands over its navigate function. */
export function bindRouter(route: ((url: string, replace?: boolean) => void) | null): void {
  routeTo = route;
}

/**
 * Where a click on a link goes inside the app, or null when the browser should
 * have it: a new tab or window, a download, another site, an anchor on the page,
 * a page this app doesn't show, or a link that handled its own click
 * (defaultPrevented: it navigated already).
 */
export function linkTarget(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
  const href = link?.getAttribute('href');
  if (!link || !href || href.startsWith('#') || link.hasAttribute('download')) return null;
  if (link.target && !/^_?self$/i.test(link.target)) return null;
  const target = new URL(href, globalThis.location.href);
  if (target.origin !== globalThis.location.origin) return null;
  const local = target.pathname + target.search + target.hash;
  return routerScope.value.test(local) ? local : null;
}

/** Move the address bar. The workspace calls this when the focused tile changes. */
export function commitAddress(url: string, replace = false): void {
  routeTo?.(url, replace);
}

/** True on a tablet or desktop, while tiles are what the main area shows. */
export const wideWorkspace = signal(false);

type TileFollow = (local: string, tile: string | null) => 'tile' | 'address' | 'browser';
interface WorkspaceHandlers {
  readonly follow: TileFollow;
  readonly focus: (id: string) => boolean;
  readonly address: (url: string) => void;
  readonly incoming: (url: string) => boolean;
  readonly current: () => string | null;
  readonly sectionOpen: (id: string) => boolean;
  readonly conversationsOnScreen: () => readonly string[];
}
const noTiles: WorkspaceHandlers = {
  follow: () => 'browser',
  focus: () => false,
  address: () => undefined,
  incoming: () => false,
  current: () => null,
  sectionOpen: () => false,
  conversationsOnScreen: () => [],
};
// A signal, so what reads sectionOpen() or conversationsOnScreen() updates once the tiles load.
const bound = signal<WorkspaceHandlers>(noTiles);
let tiles: WorkspaceHandlers = noTiles;

/**
 * The tiles (a chunk loaded only on wide screens) register themselves when
 * they load. Until then navigation is the one screen; on load the tiles adopt
 * the address as it is by then.
 */
export function bindWorkspace(handlers: WorkspaceHandlers | null): void {
  tiles = handlers ?? noTiles;
  bound.value = tiles;
}

/** Whether a tile of this section is open (false on phones and before the tiles load). */
export function sectionOpen(id: string): boolean {
  return bound.value.sectionOpen(id);
}

/** Conversations shown in chat tiles on screen (none on phones and before the tiles load). */
export function conversationsOnScreen(): readonly string[] {
  return bound.value.conversationsOnScreen();
}

/** The address changed. The tiles apply it without dropping the other tiles. */
export function noteAddress(url: string): void {
  tiles.address(url);
}

/** A rail click focuses a tile of that section when one is already open. */
export function focusOpenSection(id: string): boolean {
  return tiles.focus(id);
}

/** The tile a screen is drawn in (null on a phone, or outside the tiles). */
export const TileContext = createContext<string | null>(null);

/** The tile this screen is in: pass it to navigate() from code that runs after an await. */
export function useTile(): string | null {
  return useContext(TileContext);
}

/**
 * The tile an action belongs to right now (the focused one, or the one an open
 * dialog came from). Read it before an await and pass it to navigate(), so the
 * answer lands where the action started even if the person moved on.
 */
export function currentTile(): string | null {
  return tiles.current();
}

/**
 * The page a same-origin URL opens: an old URL that moved goes straight where
 * it lives now (/lists?id=… to the Planner while its flag is on), so a tile
 * opens the right section. A few steps, for a move that leads to another.
 */
function settledUrl(target: URL): string {
  let local = target.pathname + target.search + target.hash;
  if (target.origin !== globalThis.location.origin) return local;
  for (let step = 0; step < 3; step++) {
    const next = movedTo(local);
    if (!next || next === local) break;
    local = next;
  }
  return local;
}

/**
 * Go somewhere: inside the app when it shows that page, otherwise a full page load.
 * On a wide screen the page opens in `tile` (default: the current tile). The
 * address follows only when that tile is the focused one.
 */
export function navigate(url: string, options: { readonly replace?: boolean; readonly tile?: string | null } = {}): void {
  const target = new URL(url, globalThis.location.href);
  const local = settledUrl(target);
  const inApp = target.origin === globalThis.location.origin && routerScope.value.test(local);
  if (inApp && routeTo) {
    if (tiles.follow(local, options.tile ?? null) === 'tile') return;
    routeTo(local, options.replace);
    return;
  }
  if (options.replace) globalThis.location.replace(target.href);
  else globalThis.location.assign(target.href);
}

/**
 * A page opened from outside the app's screens (a notification click): on a
 * wide screen it goes to the tile already showing it, else the focused tile of
 * that section, else a tile of that section, else a new tile.
 */
export function openLink(url: string): void {
  const target = new URL(url, globalThis.location.href);
  const local = settledUrl(target);
  const inApp = target.origin === globalThis.location.origin && routerScope.value.test(local);
  if (inApp && routeTo && tiles.incoming(local)) return;
  navigate(url);
}

export interface PanelSpec {
  /** Opening another panel with the same key replaces it; closePanel(key) closes only it. */
  readonly key: string;
  /** Already translated. */
  readonly title: string;
  readonly render: () => ComponentChildren;
}

/** The side panel: a column beside the screen on wide screens, a sheet on phones. */
export const panel = signal<PanelSpec | null>(null);

export function openPanel(spec: PanelSpec): void {
  panel.value = spec;
}

export function closePanel(key?: string): void {
  if (key === undefined || panel.value?.key === key) panel.value = null;
}

/** Unread counts by live topic, shown on nav items (NavEntry.badge). */
export const badges = signal<ReadonlyMap<string, number>>(new Map());

export function setBadge(topic: string, count: number): void {
  if ((badges.value.get(topic) ?? 0) === count) return;
  badges.value = new Map(badges.value).set(topic, count);
}
