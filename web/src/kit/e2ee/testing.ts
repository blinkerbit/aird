// A stand-in for lib/e2ee in tests of the key screens and the kit's E2EE
// parts, so they don't depend on the real crypto:
//
//   vi.mock('@lib/e2ee', () => import('@kit/e2ee/testing').then((m) => m.fakeE2EEModule));
//   import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
//   fakeE2EE.state.value = 'pending';
//   fakeE2EE.impl.unlockWithPassphrase = vi.fn(() => Promise.resolve());
//
// Every call goes through `impl`, so a test swaps one function without
// touching the module. Calls not set up answer with an Error('not faked').
// keysRequest and emailKit go to `fakeE2EE.http` (set by configureE2EE, or by
// the test: `fakeE2EE.http = engine.http`), with X-Aird-Device and, on writes,
// X-Aird-Device-Sig: 'fake-sig', so a test engine's routes see them.
import { signal } from '@preact/signals';
import type { E2EEConfig, E2EEHttp, MigrationStatus, RemovedNote } from '@lib/e2ee';
import type { E2EEState, MeInfo } from '@lib/e2ee/types';
import type { E2EELib } from './lib';

type Fn = (...args: never[]) => unknown;
type Calls = { -readonly [K in keyof E2EELib as E2EELib[K] extends Fn ? K : never]?: E2EELib[K] };

const notFaked = (name: string) => () => Promise.reject(new Error(`e2ee fake: ${name} not faked`));

const IDLE_MIGRATION: MigrationStatus = { running: false, section: null, done: 0, total: null, failed: [], finished: false };

export const fakeE2EE = {
  state: signal<E2EEState>('off'),
  me: signal<MeInfo | null>({ state: 'off' }),
  deviceId: signal<string | null>('dev-this'),
  impl: {} as Calls,
  http: null as E2EEHttp | null,
  /** What the migration runner reports (lib/e2ee's migrationStatus); a test sets it. */
  migration: signal<MigrationStatus>(IDLE_MIGRATION),
  /** lib/e2ee's note that this device was removed (e2ee.removed); a test sets it. */
  removed: signal<RemovedNote | null>(null),
};

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function fakeHeaders(method: string): Record<string, string> {
  const id = fakeE2EE.deviceId.value;
  return { ...(id ? { 'X-Aird-Device': id } : {}), ...(WRITES.has(method.toUpperCase()) ? { 'X-Aird-Device-Sig': 'fake-sig' } : {}) };
}

function fakeRequest<T>(method: string, path: string, json?: unknown): Promise<T> {
  const http = fakeE2EE.http;
  if (!http) return Promise.reject(new Error('e2ee fake: keysRequest needs fakeE2EE.http'));
  const body = json === undefined ? undefined : JSON.stringify(json);
  const headers = { ...fakeHeaders(method), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) };
  return http.request<T>(path, { method: method.toUpperCase(), headers, ...(body === undefined ? {} : { body }) });
}

/** What each call answers before a test changes it. */
function defaults(): Calls {
  return {
    configureE2EE: (config: E2EEConfig) => {
      fakeE2EE.http = config.http ?? null;
    },
    startE2EE: () => Promise.resolve(),
    passkeyPrfSupported: () => Promise.resolve(true),
    confirmKitWord: (words: readonly string[], index: number, answer: string) => words[index] === answer.trim().toLowerCase(),
    signOutClear: () => Promise.resolve(),
    keysRequest: fakeRequest,
    deviceHeaders: (method: string) => fakeHeaders(method),
    emailKit: (blob: string) => fakeRequest<{ sentTo: string }>('POST', '/api/keys/kit-email', { blob }),
    kitTextFor: (words: readonly string[]) => words.join(' '),
  };
}

export function resetFakeE2EE(state: E2EEState = 'off', me: MeInfo | null = { state: state === 'off' ? 'off' : 'on' }): void {
  fakeE2EE.state.value = state;
  fakeE2EE.me.value = me;
  fakeE2EE.deviceId.value = 'dev-this';
  fakeE2EE.impl = defaults();
  fakeE2EE.http = null;
  fakeE2EE.migration.value = IDLE_MIGRATION;
  fakeE2EE.removed.value = null;
}
resetFakeE2EE();

function call(name: keyof Calls) {
  return (...args: unknown[]): unknown => {
    const fn = fakeE2EE.impl[name] as ((...a: unknown[]) => unknown) | undefined;
    return fn ? fn(...args) : notFaked(String(name))();
  };
}

const NAMES = [
  'configureE2EE',
  'startE2EE',
  'setUp',
  'confirmKitWord',
  'kitBlob',
  'unlockWithPassphrase',
  'unlockWithPasskey',
  'unlockWithKit',
  'requestApproval',
  'findPending',
  'approve',
  'removeDevice',
  'addPasskey',
  'setPassphrase',
  'rotateNow',
  'resetAccount',
  'signOutClear',
  'passkeyPrfSupported',
  'safetyNumber',
  'newRecoveryKit',
  'keyChanges',
  'acceptKeyChange',
  'openKitBlob',
  'emailKit',
  'kitTextFor',
  'keysRequest',
  'deviceHeaders',
] as const satisfies readonly (keyof Calls)[];

/** The module vi.mock hands out for '@lib/e2ee'. */
export const fakeE2EEModule = {
  e2ee: { state: fakeE2EE.state, me: fakeE2EE.me, deviceId: fakeE2EE.deviceId, removed: fakeE2EE.removed },
  ...Object.fromEntries(NAMES.map((name) => [name, call(name)])),
  isSealed: (value: unknown) => typeof value === 'string' && value.startsWith('e2e1.'),
  migrationStatus: fakeE2EE.migration,
  runMigrations: () => Promise.resolve(),
  stopMigrations: () => undefined,
  forgetRemoved: () => {
    fakeE2EE.removed.value = null;
  },
};
