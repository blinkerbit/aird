// Entry point of the web app: reads what the server put on the page,
// starts the data engine, loads who is signed in, and renders the frame with
// the router. Each section's screens load as their own chunk on first visit.
import { Component, render } from 'preact';
import type { ComponentChildren, ComponentType } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import lazy, { ErrorBoundary } from 'preact-iso/lazy';
import { LocationProvider, Route, Router, useLocation } from 'preact-iso/router';
import type { RouteDef, RouteProps } from '@contracts/section';
import { actionContext, actionsFor, createShortcuts, loadSectionActions, runAction, setLocation, setSectionLookup } from '@actions';
import type { Binding } from '@actions';
import { isEngineError, startEngine } from '@engine';
import { DialogHost } from '@kit/dialog';
import { useBreakpoint } from '@kit/layout/breakpoint';
import { EmptyState, ErrorState } from '@kit/states';
import { Toaster, toast } from '@kit/toast';
import { isBusy } from '@lib/busy';
import { setLanguage, t } from '@lib/i18n';
import { readStored, writeStored } from '@lib/storage';
import { closeCommandBar, commandBar, openCommandBar } from './command-state';
import { AppFrame } from './frame';
import { chatSocketTransport } from './live';
import { startNotices } from './notices';
import { startServiceWorker } from './pwa';
import { loadSettings, registerSettings } from './settings';
import { bindRouter, boot, linkTarget, loadMe, mayUse, me, movedTo, navigate, noteAddress, readBoot, sectionAt, sections, usableSection, wideWorkspace } from './state';

// Tiles load only on a wide screen (phones never need them). The chunk hands
// navigation to the tiles before the view mounts; the view then adopts the
// address as it is by then (a link or Back taken while it loaded included).
const Workspace = lazy(() =>
  Promise.all([import('./workspace'), import('./workspace-view')])
    .then(([tiles, view]) => {
      tiles.installWorkspace();
      return { default: view.WorkspaceView };
    })
    .catch(() => {
      if (reloadOnce()) return new Promise<never>(() => undefined);
      return { default: ChunkFailed };
    }),
);

const RELOADED_KEY = 'shell.reloadedFor';

/**
 * A chunk of an older build is gone (we were updated): reload once to get the
 * new one, unless that would lose work (an upload, a call); then the screen
 * says so and the person reloads when ready.
 */
function reloadOnce(): boolean {
  if (isBusy()) return false;
  const build = boot.value.build;
  if (readStored<string>(RELOADED_KEY, 'session') === build) return false;
  writeStored(RELOADED_KEY, build, 'session');
  globalThis.location.reload();
  return true;
}

function ChunkFailed(_props: Readonly<Partial<RouteProps>>) {
  return <ErrorState title={t('core.shell.chunkFailed')} body={t('core.shell.reload')} onRetry={() => globalThis.location.reload()} />;
}

const screens = new WeakMap<RouteDef['load'], ComponentType<RouteProps>>();

/**
 * A section screen that loads on first visit, and fails visibly instead of
 * hanging. One per route: a new one each time the app draws would make the
 * router mount the screen on show again at the next URL change.
 */
function screen(load: RouteDef['load']): ComponentType<RouteProps> {
  let found = screens.get(load);
  if (!found) {
    found = lazy(() =>
      load().catch(() => {
        if (reloadOnce()) return new Promise<never>(() => undefined);
        return { default: ChunkFailed };
      }),
    );
    screens.set(load, found);
  }
  return found;
}

/**
 * The router's own link handling, which pushes a link that handled its own
 * click a second time, never matches: the shell follows links itself (useLinks).
 */
const NO_LINKS = /^(?!)/;

/** Follows clicks on links to pages the app shows, in place, with one history entry each. */
function useLinks(): void {
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const to = linkTarget(event);
      if (to === null) return;
      event.preventDefault();
      navigate(to);
    };
    globalThis.addEventListener('click', onClick);
    return () => {
      globalThis.removeEventListener('click', onClick);
    };
  }, []);
}

/** Keeps a screen's crash inside the frame, with a way out (Try again, or going elsewhere). */
class ScreenBoundary extends Component<{ path: string; children: ComponentChildren }, { failed: boolean }> {
  override state = { failed: false };
  override componentDidCatch(error: unknown) {
    console.error(error);
    this.setState({ failed: true });
  }
  override componentDidUpdate(previous: Readonly<{ path: string }>) {
    if (previous.path !== this.props.path && this.state.failed) this.setState({ failed: false });
  }
  override render() {
    return this.state.failed ? <ErrorState title={t('core.error.generic')} onRetry={() => this.setState({ failed: false })} /> : this.props.children;
  }
}

function NotFound(_props: Readonly<Partial<RouteProps>>) {
  return <EmptyState icon="circle-help" title={t('core.shell.notFound')} />;
}

/**
 * Hands the router to navigate(), follows old URLs, tells actions where we
 * are, and on entering another section names the page after it and moves
 * focus to the screen (so screen readers start there).
 */
function RouterBridge() {
  const { url, path, route } = useLocation();
  const shown = useRef<string | null>(null);
  useLayoutEffect(() => {
    bindRouter(route);
    return () => bindRouter(null);
  }, [route]);
  useEffect(() => {
    noteAddress(url);
    const moved = movedTo(url + globalThis.location.hash);
    if (moved && moved !== url) route(moved, true);
    const section = sectionAt(path);
    setLocation(section?.id ?? '', path);
    // Its keyboard shortcuts work from the first visit.
    if (section) loadSectionActions(section).catch(() => undefined);
    const id = section?.id ?? '';
    if (shown.current !== id) {
      document.title = section ? `${t(section.title)} · ${t('core.app.name')}` : t('core.app.name');
      if (shown.current !== null) document.getElementById('main')?.focus({ preventScroll: true });
      shown.current = id;
    }
  }, [url, path, route]);
  // Old URLs that move only while a section's flag is on (movedTo) move once /api/me has said so, in the same tile.
  const who = me.value;
  useEffect(() => {
    const moved = who ? movedTo(url + globalThis.location.hash) : null;
    if (moved && moved !== url) navigate(moved, { replace: true });
  }, [who]);
  return null;
}

function Screens({ children }: Readonly<{ children: ComponentChildren }>) {
  const { path } = useLocation();
  return <ScreenBoundary path={path}>{children}</ScreenBoundary>;
}

function modalOpen(): boolean {
  return document.querySelector('dialog[open]') !== null;
}

/** The app's one key listener: Ctrl/⌘ K, then every action's shortcut. */
function useShortcuts(): void {
  useEffect(() => {
    const shortcuts = createShortcuts({
      bindings: (): Binding[] => [
        { shortcut: 'mod+k', run: () => (commandBar.value.open ? closeCommandBar() : openCommandBar()) },
        ...actionsFor(actionContext.value)
          .filter((def) => def.shortcut)
          .map((def) => ({ shortcut: def.shortcut, when: () => !modalOpen(), run: () => void runAction(def) })),
      ],
    });
    const onKey = (event: KeyboardEvent) => {
      shortcuts.handle(event);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, []);
}

const loadCommandBar = () => import('./command-bar').then((module) => module.CommandBar);

/** The command bar, loaded the first time it opens (and fetched early once the page is idle). */
function CommandBarHost() {
  const open = commandBar.value.open;
  const [Bar, setBar] = useState<ComponentType | null>(null);
  useEffect(() => {
    const idle = globalThis.requestIdleCallback ?? ((run: () => void) => setTimeout(run, 2000));
    idle(() => {
      void loadCommandBar().catch(() => undefined);
    });
  }, []);
  useEffect(() => {
    if (!open || Bar) return;
    loadCommandBar().then(
      (found) => setBar(() => found),
      () => {
        closeCommandBar();
        toast({ message: t('core.shell.chunkFailed'), tone: 'error' });
      },
    );
  }, [open, Bar]);
  return Bar ? <Bar /> : null;
}

/**
 * With end-to-end encryption: hand the sections' migrations (manifest `e2eeMigrate`)
 * to lib/e2ee, which runs them once the person's keys are open. Nothing loads without the flag.
 */
function useE2EEMigrations(): void {
  const on = me.value?.flags['e2ee'] === true;
  const wanted = on ? sections.value.filter((section) => section.e2eeMigrate && mayUse(section)) : [];
  const key = wanted.map((section) => section.id).join(',');
  useEffect(() => {
    if (!key) return;
    const loaders = Object.fromEntries(wanted.flatMap((section) => (section.e2eeMigrate ? [[section.id, section.e2eeMigrate] as const] : [])));
    void import('@lib/e2ee').then((e2ee) => e2ee.registerMigrations(loaders)).catch(() => undefined);
    // `key` names the sections.
  }, [key]);
}

/** Parts of sections that run on every page (Chat's badge and call ring), once we know who may use what. */
function AlwaysOn() {
  const [parts, setParts] = useState<readonly ComponentType[]>([]);
  useE2EEMigrations();
  const known = me.value !== null || !boot.value.user;
  const wanted = known ? sections.value.filter((section) => section.alwaysOn && mayUse(section)) : [];
  const key = wanted.map((section) => section.id).join(',');
  useEffect(() => {
    let live = true;
    const loads = wanted.flatMap((section) => (section.alwaysOn ? [section.alwaysOn().then((module) => module.default, () => null)] : []));
    void Promise.all(loads).then((found) => {
      if (live) setParts(found.filter((part): part is ComponentType => part !== null));
    });
    return () => {
      live = false;
    };
    // `key` names the sections.
  }, [key]);
  return (
    <>
      {parts.map((Part, at) => (
        <Part key={at} />
      ))}
    </>
  );
}

function MainScreens({ wide }: Readonly<{ wide: boolean }>) {
  if (wide) return <Workspace />;
  const routes = sections.value.flatMap((section) =>
    section.routes.map((route) => ({ key: `${section.id}:${route.path}`, path: route.path, component: screen(route.load) })),
  );
  return (
    <Screens>
      <Router>
        {[...routes.map((route) => <Route key={route.key} path={route.path} component={route.component} />), <Route key="404" default component={NotFound} />]}
      </Router>
    </Screens>
  );
}

/** The references' peek and viewer slot (./refs-host), loaded once the shell is up. */
function LaterRefHost() {
  const [Slot, setSlot] = useState<ComponentType | null>(null);
  // The app is never unmounted, so no guard for a late answer.
  useEffect(() => {
    import('./refs').then((refs) => setSlot(() => refs.RefHostSlot), () => undefined);
  }, []);
  return Slot ? <Slot /> : null;
}

export function App() {
  useShortcuts();
  useLinks();
  const wide = useBreakpoint() !== 'phone';
  wideWorkspace.value = wide;
  return (
    <LocationProvider scope={NO_LINKS}>
      <RouterBridge />
      <AppFrame>
        <ErrorBoundary>
          <MainScreens wide={wide} />
        </ErrorBoundary>
      </AppFrame>
      <CommandBarHost />
      <AlwaysOn />
      <Toaster />
      <DialogHost />
      <LaterRefHost />
    </LocationProvider>
  );
}

function bootFailed(error: unknown): void {
  if (isEngineError(error) && error.code === 'auth_expired') {
    globalThis.location.assign(`/login?next=${encodeURIComponent(globalThis.location.pathname + globalThis.location.search)}`);
    return;
  }
  toast({ message: t('core.shell.meFailed'), tone: 'warning' });
}

export async function start(root: HTMLElement): Promise<void> {
  const info = readBoot(root);
  boot.value = info;
  registerSettings(sections.value.flatMap((section) => section.settings ?? []));
  // Another section's action (Files' "Share…") loads that section's actions on demand.
  setSectionLookup(usableSection);
  await setLanguage(document.documentElement.lang || 'en');
  if (info.user) {
    const engine = startEngine({ user: info.user, workerUrl: info.workerUrl, transport: chatSocketTransport() });
    loadMe(engine.http).catch(bootFailed);
    // References load just after the shell, outside the first load.
    void import('./refs').then((refs) => refs.startRefs(engine.http, info.user), () => undefined);
    loadSettings(engine.http).catch(() => undefined);
    startNotices(engine);
  }
  render(<App />, root);
  startServiceWorker();
}

const root = document.getElementById('app');
if (root) void start(root);
