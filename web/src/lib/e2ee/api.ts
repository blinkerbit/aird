// The server's /api/keys/* routes (docs/e2ee-api.md §1.3). Every call carries
// X-Aird-Device once this browser has a device (§1.2), and every POST, PUT,
// PATCH and DELETE also X-Aird-Device-Sig (format §3.0): the device's Ed25519
// signature over the method, path, time and body hash, so a stolen session
// cookie alone can't change keys. Headers are passed per request: the shared
// engine client stays as it is. A 401 device_removed anywhere tells the
// account to clear this device's keys.
import { b64u, utf8 } from './crypto/bytes';
import { sha256 } from './crypto/hash';
import { L } from './crypto/label';
import { edSignRaw } from './crypto/sign';
import { e2eeHttp } from './config';
import type { AdminKey, DeviceInfo, DeviceRecord, HybridSig, MeInfo, SealedKeyring, SignedBundle, Unlock, Wrap } from './types';

/** What signs requests: this browser's device id and Ed25519 seed. */
export interface RequestDevice {
  readonly id: string;
  readonly edSeed: Uint8Array;
}

let requestDevice: RequestDevice | null = null;
let removedHandler: (() => void) | null = null;
/** Server clock minus ours, learned after a 'stale' refusal (ms). */
let clockOffset = 0;

const SIGNED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** The device that signs and names requests (null before this browser has one). */
export function setRequestDevice(device: RequestDevice | null): void {
  requestDevice = device;
}

/** Told when the server says this device was removed. */
export function onDeviceRemoved(handler: (() => void) | null): void {
  removedHandler = handler;
}

/** X-Aird-Device-Sig: `<ts>.<b64u Ed25519 over L('req|' + METHOD + '|' + pathAndQuery + '|' + ts + '|' + b64u(SHA-256(body)))>`. */
export function deviceSig(edSeed: Uint8Array, method: string, pathAndQuery: string, body: Uint8Array, ts: number = Date.now()): string {
  const signed = L(`req|${method.toUpperCase()}|${pathAndQuery}|${ts}|${b64u(sha256(body))}`);
  return `${ts}.${edSignRaw(edSeed, signed)}`;
}

/** The device headers for a request to `pathAndQuery` with this exact body text. */
export function deviceHeaders(method: string, pathAndQuery: string, bodyText = ''): Record<string, string> {
  if (!requestDevice) return {};
  const headers: Record<string, string> = { 'X-Aird-Device': requestDevice.id };
  if (SIGNED_METHODS.has(method.toUpperCase())) {
    headers['X-Aird-Device-Sig'] = deviceSig(requestDevice.edSeed, method, pathAndQuery, utf8(bodyText), Date.now() + clockOffset);
  }
  return headers;
}

/**
 * The server's time from a response's Date header (any answer has one, even a
 * 405 to HEAD). XMLHttpRequest because the engine's client doesn't hand back
 * headers. Tests swap it with setServerTimeProbe().
 */
let serverTimeProbe: () => Promise<number | null> = () =>
  new Promise((resolve) => {
    if (typeof XMLHttpRequest === 'undefined') {
      resolve(null);
      return;
    }
    const xhr = new XMLHttpRequest();
    const sent = Date.now();
    xhr.open('HEAD', '/api/keys/me');
    xhr.timeout = 10_000;
    xhr.onload = () => {
      const date = Date.parse(xhr.getResponseHeader('Date') ?? '');
      // Halfway through the round trip, to the nearest second the header gives.
      resolve(Number.isFinite(date) ? date + 500 - (Date.now() - sent) / 2 : null);
    };
    xhr.onerror = () => resolve(null);
    xhr.ontimeout = () => resolve(null);
    xhr.send();
  });

export function setServerTimeProbe(probe: (() => Promise<number | null>) | null, offset = 0): void {
  if (probe) serverTimeProbe = probe;
  clockOffset = offset;
}

async function learnClock(): Promise<void> {
  const server = await serverTimeProbe().catch(() => null);
  if (server !== null) clockOffset = Math.round(server - Date.now());
}

/**
 * The server's error code: the engine maps `{error}` bodies it knows to its
 * own codes and keeps the rest as the message ('stale_epoch', 'not_member').
 */
export function serverCode(error: unknown): string {
  const e = error as { message?: unknown; code?: unknown } | null;
  const message = typeof e?.message === 'string' ? e.message : '';
  if (/^[a-z][a-z0-9_]{1,40}$/.test(message)) return message;
  return typeof e?.code === 'string' ? e.code : 'internal';
}

export function isStatus(error: unknown, status: number): boolean {
  return (error as { status?: unknown } | null)?.status === status;
}

/**
 * A request to /api/keys/* with this device's headers (and signature, for
 * writes). Sections use it for the routes lib/e2ee doesn't wrap (migrations,
 * the vault, vault shares). `path` is the path and query exactly as sent.
 */
export async function keysRequest<T>(method: string, path: string, json?: unknown): Promise<T> {
  const upper = method.toUpperCase();
  const body = json === undefined ? undefined : JSON.stringify(json);
  const send = () => {
    const headers: Record<string, string> = { ...deviceHeaders(upper, path, body ?? '') };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return e2eeHttp().request<T>(path, { method: upper, headers, ...(body === undefined ? {} : { body }) });
  };
  try {
    try {
      return await send();
    } catch (error) {
      // 401 bad_device_sig, detail 'stale': this device's clock is off. Learn the
      // server's, sign again with a fresh ts (never the same signature) and retry once.
      if (!(SIGNED_METHODS.has(upper) && isStatus(error, 401) && serverCode(error) === 'stale')) throw error;
      await learnClock();
      return await send();
    }
  } catch (error) {
    if (serverCode(error) === 'device_removed') removedHandler?.();
    throw error;
  }
}

const call = keysRequest;

const seg = (part: string) => encodeURIComponent(part);

// ---- account ---------------------------------------------------------------

export const getMe = () => call<MeInfo>('GET', '/api/keys/me');

export interface DevicePost {
  readonly record: DeviceRecord;
  readonly cert: HybridSig;
  readonly wrap: Wrap;
}

export const postSetup = (body: { bundle: SignedBundle; keyring: SealedKeyring; unlocks: Unlock[]; device: DevicePost }) =>
  call<unknown>('POST', '/api/keys/setup', body);

export const postUnlock = (unlock: Unlock) => call<unknown>('POST', '/api/keys/unlocks', { unlock });

export const deleteUnlock = (kind: string, id: string) => call<unknown>('DELETE', `/api/keys/unlocks/${seg(kind)}/${seg(id)}`);

export const postRotate = (body: {
  bundle: SignedBundle;
  keyring: SealedKeyring;
  unlocks: { kind: string; id: string; unlock: Unlock }[];
  devices: { id: string; wrap: Wrap; cert: HybridSig }[];
}) => call<unknown>('POST', '/api/keys/rotate', body);

export const postReset = (body: { bundle: SignedBundle; keyring: SealedKeyring; unlocks: Unlock[]; device: DevicePost }) =>
  call<unknown>('POST', '/api/keys/reset', { confirm: 'RESET', ...body });

/** The locked kit by email (after setup: the route needs an active device). */
export const postKitEmail = (blob: string) => call<{ sentTo: string }>('POST', '/api/keys/kit-email', { blob });

// ---- devices ---------------------------------------------------------------

export const postDevice = (record: DeviceRecord) => call<{ id: string }>('POST', '/api/keys/devices', { record });

export const getDevices = () => call<DeviceInfo[]>('GET', '/api/keys/devices');

export const approveDevice = (id: string, cert: HybridSig, wrap: Wrap, via?: 'passphrase' | 'kit' | 'passkey') =>
  call<unknown>('POST', `/api/keys/devices/${seg(id)}/approve`, via ? { cert, wrap, via } : { cert, wrap });

export const renameDevice = (id: string, name: string) => call<unknown>('PATCH', `/api/keys/devices/${seg(id)}`, { name });

export const deleteDevice = (id: string) => call<unknown>('DELETE', `/api/keys/devices/${seg(id)}`);

/** Signing out: this device removes itself, signed by itself, without making the account rotate. */
export const leaveDevice = (id: string) => call<unknown>('DELETE', `/api/keys/devices/${seg(id)}?leaving=1`);

// ---- admin recovery (docs/e2ee-admin-recovery.md §4.2; the caller is an admin) ----

/** Make `key` the server's current recovery key (signed by this admin's newest generation). */
export const postAdminKey = (key: AdminKey) => call<{ id: string }>('POST', '/api/keys/admin/key', key);

/** GET /api/keys/admin/recover/<user>: only sealed material, the admin lock with its wrap, and the pending devices. */
export interface RecoverAnswer {
  readonly user: string;
  readonly gen: number;
  readonly keyring: SealedKeyring;
  readonly bundles: readonly SignedBundle[];
  readonly unlock: Unlock;
  /** Newest first. */
  readonly pending: readonly { readonly record: DeviceRecord }[];
}

export const getRecover = (user: string) => call<RecoverAnswer>('GET', `/api/keys/admin/recover/${seg(user)}`);

export const postRecoverApprove = (user: string, body: { device: string; cert: HybridSig; wrap: Wrap }) =>
  call<{ ok: boolean }>('POST', `/api/keys/admin/recover/${seg(user)}/approve`, body);

// ---- people ----------------------------------------------------------------

export interface LogEntry {
  readonly seq: number;
  readonly user: string;
  readonly kind: string;
  readonly subject: string;
  readonly body: string;
  readonly prev: string;
  readonly at: number;
  /** Optional (format §4): `left` on a device-remove made by the device itself at sign-out. Hashed when present. */
  readonly why?: string;
  readonly hash: string;
}

export interface PersonAnswer {
  readonly user: string;
  readonly state: 'on' | 'off';
  readonly bundles?: readonly SignedBundle[];
  /** Active devices, then removed ones that had been approved (`state: 'removed'`, `removedAt` in ms or null). */
  readonly devices?: readonly PersonDevice[];
  /** Up to 2000 entries after the `after_<user>` asked for (from the start if none), oldest first. */
  readonly log?: readonly LogEntry[];
  /** Pass as `after` to getLog for the next page; null when `log` reached the newest entry. */
  readonly logNext?: number | null;
}

export interface LogPage {
  readonly user: string;
  readonly log: readonly LogEntry[];
  readonly logNext: number | null;
}

/** The next page of `user`'s key log: entries with seq > `after`, oldest first. */
export const getLog = (user: string, after: number) => call<LogPage>('GET', `/api/keys/log/${seg(user)}?after=${String(after)}`);

export interface PersonDevice {
  readonly record: DeviceRecord;
  readonly cert: HybridSig;
  readonly state?: 'active' | 'removed';
  readonly removedAt?: number | null;
}

/** At most 100 people a call (the route's limit). */
export const PEOPLE_PER_CALL = 100;

/** People's keys; `after` asks for only the log entries after a seq this device verified before. */
export async function getPeople(users: readonly string[], after?: ReadonlyMap<string, number>): Promise<PersonAnswer[]> {
  if (!users.length) return [];
  const parts = users.map((user) => `u=${encodeURIComponent(user)}`);
  for (const [user, seq] of after ?? []) if (users.includes(user)) parts.push(`after_${encodeURIComponent(user)}=${String(seq)}`);
  const query = parts.join('&');
  const answer = await call<PersonAnswer[] | { people: PersonAnswer[] }>('GET', `/api/keys/people?${query}`);
  return Array.isArray(answer) ? answer : (answer.people ?? []);
}

// ---- spaces ----------------------------------------------------------------

export interface EpochEnvelope {
  readonly record: EpochRecord;
  readonly sig: HybridSig;
}

export interface EpochRecord {
  readonly v: 1;
  readonly space: string;
  readonly epoch: number;
  readonly by: string;
  readonly dev: string;
  readonly gen: number;
  readonly commit: string;
  readonly prevCt: { readonly iv: string; readonly ct: string } | null;
  readonly at: number;
}

export interface SpaceAnswer {
  readonly space: string;
  readonly state: 'plain' | 'e2e';
  readonly epoch: number;
  readonly rotateNeeded: boolean;
  readonly ready: boolean;
  readonly members: readonly { readonly user: string; readonly on: boolean }[];
  readonly waiting: readonly string[];
  readonly myWrap?: { readonly epoch: number; readonly gen: number; readonly wrap: Wrap } | null;
  readonly epochs?: readonly EpochEnvelope[];
}

export function getSpace(space: string, before?: number): Promise<SpaceAnswer> {
  const query = before === undefined ? '' : '?before=' + String(before);
  return call<SpaceAnswer>('GET', `/api/keys/spaces/${seg(space)}${query}`);
}

export async function getSpaces(spaces: readonly string[]): Promise<SpaceAnswer[]> {
  const answer = await call<SpaceAnswer[] | { spaces: SpaceAnswer[] }>('POST', '/api/keys/spaces/batch', { spaces });
  return Array.isArray(answer) ? answer : (answer.spaces ?? []);
}

export const postEpoch = (space: string, body: { record: EpochRecord; sig: HybridSig; wraps: Record<string, Wrap>; legacy?: { epoch0: EpochEnvelope } }) =>
  call<unknown>('POST', `/api/keys/spaces/${seg(space)}/epochs`, body);

export const postWraps = (space: string, epoch: number, wraps: Record<string, Wrap>) =>
  call<unknown>('POST', `/api/keys/spaces/${seg(space)}/wraps`, { epoch, wraps });

export interface GrantsAnswer {
  readonly grants: readonly { readonly space: string; readonly epoch: number; readonly members: readonly string[] }[];
  readonly ready: readonly { readonly space: string; readonly kind: string }[];
  readonly rotate: readonly string[];
}

export const getGrants = () => call<GrantsAnswer>('GET', '/api/keys/grants');
