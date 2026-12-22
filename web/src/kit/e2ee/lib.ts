// The way into lib/e2ee for the key screens and the kit's E2EE parts. It is
// always loaded on demand, so nothing here pulls crypto into a first load.
import type * as Lib from '@lib/e2ee';

export type E2EELib = typeof Lib;
export type { KeyChange } from '@lib/e2ee/types';

let loading: Promise<E2EELib> | null = null;

/** lib/e2ee, loaded once (a failed load is tried again next time). */
export function loadE2EE(): Promise<E2EELib> {
  loading ??= import('@lib/e2ee').then(
    (lib) => lib,
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/**
 * lib/e2ee if this page has started loading it, else null; never starts a
 * load. The host loads it at page start only with the e2ee flag on, so code
 * that must not load crypto for everyone (a plain share) asks this first.
 */
export function startedE2EE(): Promise<E2EELib> | null {
  return loading;
}

/** Run a library call so that a throw becomes a rejection (some calls throw before their promise). */
export function settle<T>(work: () => Promise<T> | T): Promise<T> {
  return Promise.resolve().then(work);
}

/** Tests: load again (vi.mock swaps the module). */
export function forgetE2EE(): void {
  loading = null;
}
