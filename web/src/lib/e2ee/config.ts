// What lib/e2ee needs from the page, handed over by the shell before
// startE2EE(): the engine's HTTP client, who is signed in, the flags from
// /api/me, and the live socket. lib may not import the engine or the shell
// (scripts/eslint-plugin-aird-web.mjs), so they come in here, like lib/refs.
// Tests call configureE2EE() with fakes.

/** The part of the engine's Http that lib/e2ee uses (see engine/http.ts). */
export interface E2EEHttp {
  request<T = unknown>(
    url: string,
    options?: {
      readonly method?: string;
      readonly json?: unknown;
      /** Sent as is (lib/e2ee sends JSON text itself, so the signature covers the exact bytes). */
      readonly body?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<T>;
}

/** A frame on the page's live socket (lib/legacy/chat/socket's ChatFrame). */
export type LiveFrame = Readonly<Record<string, unknown>> & { readonly type: string };

export interface E2EELive {
  /** Every frame; returns the unsubscribe. */
  subscribe(listener: (frame: LiveFrame) => void): () => void;
}

export interface E2EEConfig {
  readonly http?: E2EEHttp | null;
  /** The signed-in username. */
  readonly user?: string | null;
  /** /api/me's flags: `e2ee === false` means the library stays 'disabled'. */
  readonly flags?: Readonly<Record<string, boolean | undefined>> | null;
  /** The live socket; by default the page's /ws/chat (lib/legacy/chat/socket). */
  readonly live?: E2EELive | null;
  /** Asks the engine to follow live topic 'keys' (an empty watch on apps/keys/source). */
  readonly followTopic?: (() => void) | null;
  /** The site's host for the kit text and the passkey rp id (default location.hostname). */
  readonly host?: string | null;
  /** A name for this device ("Chrome on Windows"); worked out from the user agent when left out. */
  readonly deviceName?: string | null;
  /** Starts the e2ee worker (apps/keys/workers/keys.worker.ts); without it the slow jobs run on the page. */
  readonly worker?: (() => Worker) | null;
}

interface State {
  http: E2EEHttp | null;
  user: string | null;
  flags: Readonly<Record<string, boolean | undefined>> | null;
  live: E2EELive | null;
  followTopic: (() => void) | null;
  host: string | null;
  deviceName: string | null;
  worker: (() => Worker) | null;
}

const state: State = { http: null, user: null, flags: null, live: null, followTopic: null, host: null, deviceName: null, worker: null };

/** Hand over (or replace) what lib/e2ee needs. Fields left out stay as they were. */
export function configureE2EE(config: E2EEConfig): void {
  for (const key of Object.keys(config) as (keyof E2EEConfig)[]) {
    (state as unknown as Record<string, unknown>)[key] = config[key] ?? null;
  }
}

export class E2EEUnavailable extends Error {
  readonly code = 'offline';
  constructor() {
    super('e2ee: no HTTP client (configureE2EE was not called).');
    this.name = 'E2EEUnavailable';
  }
}

export function e2eeHttp(): E2EEHttp {
  if (!state.http) throw new E2EEUnavailable();
  return state.http;
}

export function e2eeUser(): string | null {
  return state.user;
}

export function e2eeFlags(): Readonly<Record<string, boolean | undefined>> | null {
  return state.flags;
}

export function e2eeLive(): E2EELive | null {
  return state.live;
}

export function e2eeFollowTopic(): (() => void) | null {
  return state.followTopic;
}

export function e2eeHost(): string {
  if (state.host) return state.host;
  return typeof location === 'undefined' ? 'localhost' : location.hostname;
}

export function e2eeDeviceName(): string | null {
  return state.deviceName;
}

export function e2eeWorker(): (() => Worker) | null {
  return state.worker;
}

/** Tests: forget everything. */
export function resetE2EEConfig(): void {
  configureE2EE({ http: null, user: null, flags: null, live: null, followTopic: null, host: null, deviceName: null, worker: null });
}
