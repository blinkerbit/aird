// What the shell knows: the page it was served with, who is signed in, which
// sections exist and which of them run here, and where things are.
import { computed, signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import type { RouteDef, SectionManifest } from '@contracts/section';
import type { Me } from '@contracts/wire.generated';
import type { Http } from '@engine';
import { sections as allSections } from './sections.generated';

/**
 * What the server put on the shell page:
 *   <div id="app" data-user="ana" data-worker="/static/app/worker-HASH.js" data-build="…"
 *        data-workers='{"mail-io":"/static/app/worker-mail-io-HASH.js"}' data-scope="next,mail">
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
  /** First URL segments the server shows this person from the new app, for until /api/me loads. */
  readonly scope: readonly string[];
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
    scope: (data.scope ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  };
}

export const boot = signal<Boot>({ user: null, workerUrl: null, workers: new Map(), build: '', staging: false, scope: [] });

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

/** Whether the section's new screens are switched on for this person (the old page serves it otherwise). */
export function runsHere(section: SectionManifest, who: Me | null = me.value): boolean {
  if (section.staging) return true;
  // Until /api/me loads: what the server said it shows from here (it served this page).
  if (!who) return segments(section).some((part) => boot.value.scope.includes(part));
  return who.uiNext[section.id] === 1;
}

/** First path segments a section's routes use: '/mail/:id' → 'mail'. */
function segments(section: SectionManifest): string[] {
  return [...new Set(section.routes.map((route) => route.path.split('/')[1] ?? '').filter((part) => part && !part.startsWith(':') && part !== '*'))];
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The shell's own screens (not sections); the server serves them to everyone signed in. */
export const SHELL_ROUTES: readonly RouteDef[] = [{ path: '/next', load: () => import('./screens/new-look') }];

/** Paths this app shows itself; links elsewhere load the page from the server. */
export const routerScope = computed(() => {
  const parts = [
    ...SHELL_ROUTES.map((route) => route.path.split('/')[1] ?? ''),
    ...sections.value.filter((section) => mayUse(section) && runsHere(section)).flatMap(segments),
  ];
  // Matches nothing when no section runs here.
  return parts.length ? new RegExp(`^/(?:${parts.map(escape).join('|')})(?:[/?#]|$)`) : /^(?!)/;
});

export function sectionAt(path: string): SectionManifest | null {
  const first = path.split(/[/?#]/)[1] ?? '';
  return sections.value.find((section) => segments(section).includes(first)) ?? null;
}

/** The route an old URL (a bookmark, a link in an email) now lives at, if it moved. */
export function movedTo(url: string): string | null {
  for (const section of sections.value) {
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

/** Go somewhere: inside the app when it shows that page, otherwise a full page load. */
export function navigate(url: string, options: { readonly replace?: boolean } = {}): void {
  const target = new URL(url, globalThis.location.href);
  const local = target.pathname + target.search + target.hash;
  if (target.origin === globalThis.location.origin && routeTo && routerScope.value.test(local)) {
    routeTo(local, options.replace);
    return;
  }
  if (options.replace) globalThis.location.replace(target.href);
  else globalThis.location.assign(target.href);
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
