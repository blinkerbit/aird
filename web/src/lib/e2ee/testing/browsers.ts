// Several browsers in one test: each is its own copy of lib/e2ee (fresh module
// state from vi.resetModules) with its own IndexedDB (a new fake-indexeddb
// factory), signed in as one person against the shared FakeKeysServer.
// Calls go through run(), which points the global indexedDB at that browser's
// database first; tests run browsers one after another, never at once.
import { IDBFactory } from 'fake-indexeddb';
import { vi } from 'vitest';
import type { FakeKeysServer } from './fake-server';
import type * as LibModule from '../index';
import type * as GrantsModule from '../grants';
import type * as StartModule from '../account/start';
import type * as StoreModule from '../store';
import type * as PeopleModule from '../people';

type Lib = typeof LibModule;
type Grants = typeof GrantsModule;
type Start = typeof StartModule;
type Store = typeof StoreModule;
type People = typeof PeopleModule;

export interface Browser {
  readonly user: string;
  readonly lib: Lib;
  readonly grants: Grants;
  readonly start: Start;
  readonly store: Store;
  readonly people: People;
  readonly idb: IDBFactory;
  run<T>(fn: (lib: Lib) => Promise<T> | T): Promise<T>;
}

const globals = globalThis as unknown as { indexedDB: IDBFactory };

export async function openBrowser(server: FakeKeysServer, user: string, options: { idb?: IDBFactory } = {}): Promise<Browser> {
  vi.resetModules();
  const lib = await import('../index');
  const grants = await import('../grants');
  const start = await import('../account/start');
  const store = await import('../store');
  const people = await import('../people');
  const idb = options.idb ?? new IDBFactory();
  lib.configureE2EE({ http: server.http(user), user, flags: { e2ee: true }, host: 'aird.test', deviceName: `${user}'s test browser`, live: { subscribe: () => () => undefined } });
  const browser: Browser = {
    user,
    lib,
    grants,
    start,
    store,
    people,
    idb,
    async run(fn) {
      globals.indexedDB = idb;
      return fn(lib);
    },
  };
  return browser;
}

/** A person with encryption on in a new browser (setUp done, grants run once). */
export async function personOn(server: FakeKeysServer, user: string, opts: { passphrase?: string } = {}): Promise<Browser & { words: string[] }> {
  const browser = await openBrowser(server, user);
  const { words } = await browser.run(async (lib) => {
    await lib.startE2EE();
    return lib.setUp(opts);
  });
  return Object.assign(browser, { words });
}

/** Stop every browser's timers and wipe their databases. */
export async function closeAll(browsers: readonly Browser[]): Promise<void> {
  for (const browser of browsers) await browser.run((lib) => lib.signOutClear());
}
