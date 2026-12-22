// A section describes itself in web/src/apps/<id>/manifest.ts. The build
// collects every manifest into the shell's registry, so adding a section never
// edits a shared file. Keep manifests tiny: everything heavy is behind load().
import type { ComponentType } from 'preact';
import type { ActionDef } from './actions';
import type { RefKindDef } from './refs';
import type { SearchProvider } from './search';
import type { IconName, MessageKey } from './ui';
import type { SettingKey } from './wire.generated';
import type { MigrationLoader } from './e2ee-migrate';

export interface RouteProps {
  /** Route parameters from the path pattern. */
  params: Readonly<Record<string, string>>;
  /** Query string values. */
  query: Readonly<Record<string, string>>;
}

export interface RouteDef {
  /** preact-iso pattern. Paths keep the old UI's URLs: '/chat', '/files/*', '/lists'. */
  path: string;
  /** The screen, loaded on first visit as the section's own chunk. */
  load: () => Promise<{ default: ComponentType<RouteProps> }>;
}

/** An old URL form the section still answers, such as /lists?id=… or /polls#id. */
export interface LegacyUrl {
  /** Tested against pathname + search + hash. */
  match: RegExp;
  /** The route to open instead. */
  to: (match: RegExpExecArray) => string;
}

export interface NavEntry {
  /** Position in the nav, lower first. */
  order: number;
  /** Where the nav item goes. */
  path: string;
  /** Live topic whose unread count shows as a badge, if any. */
  badge?: string;
  /**
   * Sections this one stands in for (the Planner for Lists and Polls). Once
   * /api/me says this section's `flag` is on, their nav items hide and this
   * one shows; until then this one hides. Their URLs open here through this
   * section's `legacyUrls`, which apply only while its flag is on.
   */
  replaces?: readonly string[];
}

export interface SettingDef {
  key: SettingKey;
  default: unknown;
  /** 'account' syncs through /api/settings; 'device' stays in this browser. */
  scope: 'account' | 'device';
}

export interface SectionManifest {
  /** The folder name under web/src/apps. */
  id: string;
  title: MessageKey;
  icon: IconName;
  /** Plugin id from aird/plugins/access.py that gates the section, or null. */
  plugin: string | null;
  /**
   * Feature flag the section needs (Admin → Features), for example
   * 'super_search'. While it is off, the section's nav item, actions and search
   * hide, as when its plugin is off; its screens still say why if opened.
   * Its `legacyUrls` apply only once /api/me says the flag is on.
   */
  flag?: string;
  /** Absent: the section has no nav item (Help, for example). */
  nav?: NavEntry;
  routes: readonly RouteDef[];
  legacyUrls?: readonly LegacyUrl[];
  actions?: () => Promise<readonly ActionDef[]>;
  search?: () => Promise<SearchProvider>;
  /**
   * The reference kinds this section owns (a sign, its suggestions, chip, peek
   * and full view; docs/references-api.md §5), loaded lazily like `search`:
   *   refs: () => import('./refs').then((m) => m.default),
   */
  refs?: () => Promise<readonly RefKindDef[]>;
  settings?: readonly SettingDef[];
  /** Live topic areas this section listens to, for example ['mail']. */
  liveTopics?: readonly string[];
  /** Only on staging servers (AIRD_STAGING=1), like the kit gallery at /dev/kit. */
  staging?: boolean;
  /**
   * Mounted on every new-UI page for people who may use the section, whether
   * or not its own screens are switched on: Chat's unread badge, call ring and
   * popup. Keep it small; it loads right after the first screen.
   */
  alwaysOn?: () => Promise<{ default: ComponentType }>;
  /**
   * Moves the person's own plain data in this section to end-to-end once they
   * turn encryption on (contracts/e2ee-migrate.ts), loaded only when there is
   * work to do: e2eeMigrate: () => import('./e2ee/migrate'),
   */
  e2eeMigrate?: MigrationLoader;
}
