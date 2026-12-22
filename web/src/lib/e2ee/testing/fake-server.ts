// An in-memory /api/keys/* for lib/e2ee's tests: accounts, devices, the key
// log, spaces, epochs, wraps and grants, with the server's main checks (device
// signatures on writes, certs, stale epochs, missing wraps) so the library is
// tested against something that refuses what the real server refuses
// (aird/next/keys, docs/build-notes/e2ee-built-A.md). Test-only: nothing imports it but tests.
import { b64u, fromB64u, utf8 } from '../crypto/bytes';
import { kid, sha256 } from '../crypto/hash';
import { L } from '../crypto/label';
import { edVerifyRaw, hverify } from '../crypto/sign';
import { logBody, logEntryHash } from '../people/log';
import type { E2EEHttp } from '../config';
import type { EpochEnvelope, LogEntry, SpaceAnswer } from '../api';
import type { AdminKeyRecord, DeviceRecord, HybridSig, SealedKeyring, SignedBundle, Unlock, Wrap } from '../types';

/** The engine's EngineError codes by status (any 401 is auth_expired there too). */
const CODES: Readonly<Record<number, string>> = { 401: 'auth_expired', 403: 'forbidden', 404: 'not_found', 409: 'conflict' };

export class FakeHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, error: string, detail?: string) {
    super(detail ?? error);
    this.status = status;
    this.code = CODES[status] ?? 'bad_request';
  }
}

interface DeviceRow {
  state: 'pending' | 'active' | 'removed';
  record: DeviceRecord;
  cert: HybridSig | null;
  wrap: Wrap | null;
  removedAt?: number;
}

interface Account {
  state: 'on';
  gen: number;
  keyring: SealedKeyring;
  bundles: SignedBundle[];
  unlocks: Map<string, Unlock>;
  rotateNeeded: boolean;
}

interface SpaceRow {
  state: 'plain' | 'e2e';
  epoch: number;
  rotateNeeded: boolean;
  epochs: EpochEnvelope[];
  wraps: Map<string, { epoch: number; gen: number; wrap: Wrap }>;
}

const fail = (status: number, error: string, detail?: string): never => {
  throw new FakeHttpError(status, error, detail);
};

const pub = (b: SignedBundle['bundle']) => ({ ed: fromB64u(b.ed), pq: fromB64u(b.pq) });

/** The unlock without its wrap: what its log entries are about. */
function unlockAbout(unlock: Unlock): Omit<Unlock, 'wrap'> {
  const { v, kind, id, params, pub, sig } = unlock;
  return { v, kind, id, params, pub, ...(sig ? { sig } : {}) };
}

/** Setup, reset and a new device carry the record whose key signs the request (format §3.0). */
function newRecordIn(parts: readonly string[], json: Record<string, unknown>): DeviceRecord | null {
  if (parts[0] === 'setup' || parts[0] === 'reset') return (json['device'] as { record: DeviceRecord }).record;
  if (parts[0] === 'devices' && parts.length === 1) return json['record'] as DeviceRecord;
  return null;
}

export interface Call {
  readonly user: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
}

export class FakeKeysServer {
  readonly accounts = new Map<string, Account>();
  readonly devices = new Map<string, Map<string, DeviceRow>>();
  readonly log: LogEntry[] = [];
  readonly members = new Map<string, Set<string>>();
  readonly spaces = new Map<string, SpaceRow>();
  readonly calls: Call[] = [];
  readonly kitEmails: { user: string; blob: string }[] = [];
  /** Server clock minus real time (clock-skew tests). */
  skewMs = 0;
  /** Log entries per page (A's server: 2000). */
  logPage = 2000;
  /** Act like a server that ignores after_<user> and always sends the log from the start. */
  ignoreAfter = false;
  /** People who may reset (a fresh sign-in); others get 403 fresh_sign_in. */
  freshSignIn = new Set<string>();
  /** Admin recovery (docs/e2ee-admin-recovery.md §3, §4): the admins, the managed accounts and the keys, oldest first. */
  readonly admins = new Set<string>();
  readonly managed = new Set<string>();
  readonly adminKeys: { record: AdminKeyRecord; sig: HybridSig; retiredAt: number | null }[] = [];
  /** Who approved each device that an admin approved through recovery ('admin:<caller>'). */
  readonly approvedBy = new Map<string, string>();
  #seen = new Set<string>();

  /** The server's current admin recovery key. */
  currentAdminKey(): { record: AdminKeyRecord; sig: HybridSig } | null {
    return this.adminKeys.find((key) => key.retiredAt === null) ?? null;
  }

  /** The client for one signed-in person. */
  http(user: string): E2EEHttp {
    return {
      request: <T>(url: string, options: Parameters<E2EEHttp['request']>[1] = {}): Promise<T> => {
        try {
          return Promise.resolve(structuredClone(this.#handle(user, url, options)) as T);
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    };
  }

  setMembers(space: string, users: readonly string[]): void {
    this.members.set(space, new Set(users));
    const row = this.spaces.get(space);
    if (!row) return;
    for (const member of [...row.wraps.keys()]) {
      if (!users.includes(member)) {
        row.wraps.delete(member);
        if (row.state === 'e2e') row.rotateNeeded = true;
      }
    }
  }

  devicesOf(user: string): Map<string, DeviceRow> {
    let map = this.devices.get(user);
    if (!map) {
      map = new Map();
      this.devices.set(user, map);
    }
    return map;
  }

  #append(user: string, kind: string, subject: string, about: unknown, why?: string): void {
    const mine = this.log.filter((e) => e.user === user);
    const prev = mine.length ? mine[mine.length - 1]!.hash : '';
    const entry = { seq: this.log.length + 1, user, kind, subject, body: logBody(about), prev, at: Date.now(), ...(why ? { why } : {}) };
    this.log.push({ ...entry, hash: logEntryHash(entry) });
  }

  #checkSig(user: string, method: string, path: string, headers: Record<string, string>, body: string, bodyRecord: DeviceRecord | null): DeviceRow | null {
    const id = headers['X-Aird-Device'];
    if (!id) fail(401, 'bad_device_sig', 'device');
    const sig = headers['X-Aird-Device-Sig'] ?? '';
    const match = /^(\d{1,16})\.([A-Za-z0-9_-]{86})$/.exec(sig);
    if (!match) fail(401, 'bad_device_sig', 'missing');
    const ts = Number(match![1]);
    if (Math.abs(Date.now() + this.skewMs - ts) > 5 * 60_000) fail(401, 'bad_device_sig', 'stale');
    const row = this.devicesOf(user).get(id!) ?? null;
    if (row?.state === 'removed') fail(401, 'device_removed');
    const record = bodyRecord ?? row?.record;
    if (!record) fail(401, 'bad_device_sig', 'unknown_device');
    if (bodyRecord && bodyRecord.id !== id) fail(422, 'malformed', 'record.id');
    const signed = L(`req|${method}|${path}|${match![1]}|${b64u(sha256(utf8(body)))}`);
    if (!edVerifyRaw(fromB64u(record!.ed), signed, match![2])) fail(401, 'bad_device_sig', 'signature');
    const key = `${id}|${match![2]}`;
    if (this.#seen.has(key)) fail(401, 'bad_device_sig', 'replay');
    this.#seen.add(key);
    return row;
  }

  #activeDevice(row: DeviceRow | null): void {
    if (row?.state !== 'active') fail(403, 'forbidden', 'device_required');
  }

  /** Migration state per person and section (GET/PUT /api/keys/migrations). */
  readonly migrations = new Map<string, Map<string, unknown>>();

  #handle(user: string, url: string, options: Parameters<E2EEHttp['request']>[1]): unknown {
    const method = (options?.method ?? 'GET').toUpperCase();
    const headers = { ...(options?.headers ?? {}) };
    const body = options?.body;
    this.calls.push({ user, method, path: url, headers, body });
    const parsed = new URL(url, 'https://aird.test');
    const parts = parsed.pathname.split('/').slice(3).map(decodeURIComponent); // after /api/keys
    const json = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
    const deviceId = headers['X-Aird-Device'];
    const thisRow = deviceId ? this.devicesOf(user).get(deviceId) : undefined;
    if (thisRow?.state === 'removed') fail(401, 'device_removed');
    let row: DeviceRow | null = thisRow ?? null;
    if (method !== 'GET') {
      row = this.#checkSig(user, method, url, headers, body ?? '', newRecordIn(parts, json));
    }
    if (parts[0] === 'admin') return this.#admin(user, method, parts.slice(1), json, row);
    const route = `${method} ${parts[0]}${parts.length > 2 ? '/' + parts.slice(2).join('/') : ''}`;
    switch (route) {
      case 'GET me':
        return this.#me(user, deviceId);
      case 'POST setup':
        return this.#setup(user, json, false);
      case 'POST reset':
        return this.#setup(user, json, true);
      case 'POST unlocks': {
        this.#activeDevice(row);
        const unlock = json['unlock'] as Unlock;
        if (unlock.kind === 'admin') this.#swapAdminLock(user, unlock);
        this.#account(user).unlocks.set(`${unlock.kind}/${unlock.id}`, unlock);
        this.#append(user, 'unlock-set', `${unlock.kind}/${unlock.id}`, unlockAbout(unlock));
        return { kind: unlock.kind, id: unlock.id };
      }
      case 'POST rotate':
        this.#activeDevice(row);
        return this.#rotate(user, json);
      case 'POST kit-email':
        this.#activeDevice(row);
        this.kitEmails.push({ user, blob: json['blob'] as string });
        return { sentTo: 'a***@example.test' };
      case 'POST devices':
        return this.#newDevice(user, json['record'] as DeviceRecord);
      case 'GET devices':
        return [...this.devicesOf(user).values()].filter((d) => d.state !== 'removed').map((d) => ({ id: d.record.id, state: d.state, name: d.record.name }));
      case 'POST devices/approve':
        return this.#approve(user, parts[1]!, json, row);
      case 'DELETE devices':
        return this.#removeDevice(user, parts[1]!, parsed.searchParams.get('leaving') === '1' && parts[1] === deviceId);
      case 'GET people':
        return { people: parsed.searchParams.getAll('u').map((u) => this.#person(u, this.ignoreAfter ? 0 : Number(parsed.searchParams.get(`after_${u}`) ?? 0))) };
      case 'GET log':
        return { user: parts[1], ...this.#logPage(parts[1]!, Number(parsed.searchParams.get('after') ?? 0)) };
      case 'GET spaces':
        return this.#space(user, parts[1]!, parsed.searchParams.get('before'));
      case 'POST spaces/epochs':
        this.#activeDevice(row);
        return this.#epoch(user, parts[1]!, json, row!);
      case 'POST spaces/wraps':
        this.#activeDevice(row);
        return this.#wraps(user, parts[1]!, json);
      case 'GET grants':
        return this.#grants(user);
      case 'GET migrations':
        return { migrations: Object.fromEntries(this.migrations.get(user) ?? []) };
      case 'PUT migrations': {
        this.#activeDevice(row);
        const mine = this.migrations.get(user) ?? new Map<string, unknown>();
        mine.set(parts[1]!, { state: json['state'], progress: json['progress'] ?? null });
        this.migrations.set(user, mine);
        return {};
      }
      default:
        return fail(404, 'not_found', route);
    }
  }

  /** §4.3: a managed account's setup carries the lock for the current key; an unmarked one may not have one. */
  #setupAdminLock(user: string, unlocks: readonly Unlock[]): void {
    const current = this.currentAdminKey();
    const adminLocks = unlocks.filter((u) => u.kind === 'admin');
    if (this.managed.has(user) && current) {
      if (!adminLocks.some((u) => u.id === current.record.id && u.pub === current.record.pub)) fail(422, 'admin_unlock_missing');
    } else if (adminLocks.length) {
      fail(422, 'malformed', 'admin');
    }
  }

  /** set_unlock of kind admin (§4.3): only the current key, for a managed account; any other admin lock goes and the account must rotate. */
  #swapAdminLock(user: string, unlock: Unlock): void {
    const account = this.#account(user);
    const current = this.currentAdminKey();
    if (!this.managed.has(user) || !current || unlock.id !== current.record.id || unlock.pub !== current.record.pub) fail(409, 'admin_key_stale');
    for (const [key, old] of [...account.unlocks]) {
      if (old.kind !== 'admin' || old.id === unlock.id) continue;
      account.unlocks.delete(key);
      this.#append(user, 'unlock-remove', key, unlockAbout(old));
      account.rotateNeeded = true;
    }
  }

  /** The admin's routes under /api/keys/admin (§4.2): device-signed writes, admins only. */
  #admin(user: string, method: string, parts: readonly string[], json: Record<string, unknown>, row: DeviceRow | null): unknown {
    if (!this.admins.has(user)) fail(403, 'forbidden', 'admin_only');
    const route = `${method} ${parts[0]}${parts.length > 2 ? '/' + parts.slice(2).join('/') : ''}`;
    switch (route) {
      case 'POST key':
        this.#activeDevice(row);
        return this.#adminKey(user, json);
      case 'GET recover':
        return this.#recoverRead(parts[1]!);
      case 'POST recover/approve':
        this.#activeDevice(row);
        return this.#recoverApprove(user, parts[1]!, json);
      default:
        return fail(404, 'not_found', route);
    }
  }

  #adminKey(user: string, json: Record<string, unknown>) {
    const account = this.#account(user);
    const record = json['record'] as AdminKeyRecord;
    const sig = json['sig'] as HybridSig;
    if (record?.by !== user || record.gen !== account.gen || kid(fromB64u(record.pub, 1216)) !== record.id) fail(422, 'malformed');
    const bundle = account.bundles.find((b) => b.bundle.gen === record.gen)!.bundle;
    if (!hverify(pub(bundle), 'admin-key', record, sig)) fail(422, 'malformed', 'sig');
    for (const key of this.adminKeys) if (key.retiredAt === null) key.retiredAt = Date.now();
    this.adminKeys.push({ record, sig, retiredAt: null });
    this.#append(user, 'admin-key', record.id, record);
    return { id: record.id };
  }

  #recoverRead(target: string) {
    const current = this.currentAdminKey();
    const account = this.accounts.get(target);
    const lock = current ? account?.unlocks.get(`admin/${current.record.id}`) : undefined;
    if (!this.managed.has(target) || !account || !lock) return fail(404, 'no_lock');
    const pending = [...this.devicesOf(target).values()].filter((d) => d.state === 'pending').sort((a, b) => b.record.created - a.record.created);
    return { user: target, gen: account.gen, keyring: account.keyring, bundles: account.bundles, unlock: lock, pending: pending.map((d) => ({ record: d.record })) };
  }

  #recoverApprove(user: string, target: string, json: Record<string, unknown>) {
    const account = this.#account(target);
    const device = this.devicesOf(target).get(json['device'] as string) ?? fail(404, 'not_found');
    if (device.state !== 'pending') fail(409, 'not_pending');
    const newest = account.bundles[account.bundles.length - 1]!.bundle;
    if (!hverify(pub(newest), 'device', device.record, json['cert'] as HybridSig)) fail(422, 'bad_signature');
    const wrap = json['wrap'] as Wrap;
    if (wrap?.kid !== kid(fromB64u(device.record.enc))) fail(422, 'wrong_key');
    Object.assign(device, { state: 'active', cert: json['cert'], wrap });
    this.approvedBy.set(device.record.id, `admin:${user}`);
    this.#append(target, 'device-add', device.record.id, device.record);
    return { ok: true };
  }

  #account(user: string): Account {
    return this.accounts.get(user) ?? fail(409, 'not_on');
  }

  /** managed and adminRecovery (§3): the key only when managed and there is a current one. */
  #adminMe(user: string, account: Account | undefined) {
    const managed = this.managed.has(user);
    const current = this.currentAdminKey();
    if (!managed || !current) return { managed };
    return { managed, adminRecovery: { key: { record: current.record, sig: current.sig }, has: account?.unlocks.has(`admin/${current.record.id}`) ?? false } };
  }

  #me(user: string, deviceId: string | undefined) {
    const account = this.accounts.get(user);
    if (!account) return { state: 'off', bundles: [], unlocks: [], devices: [], rotateNeeded: false, require: false, migrations: {}, ...this.#adminMe(user, account) };
    const devices = [...this.devicesOf(user).values()].filter((d) => d.state !== 'removed');
    const mine = deviceId ? this.devicesOf(user).get(deviceId) : undefined;
    return {
      state: 'on',
      gen: account.gen,
      keyring: account.keyring,
      bundles: account.bundles,
      unlocks: [...account.unlocks.values()],
      devices: devices.map((d) => ({ id: d.record.id, state: d.state, record: d.record, cert: d.cert, name: d.record.name, this: d.record.id === deviceId })),
      ...(mine ? { thisDevice: { id: mine.record.id, state: mine.state, ...(mine.state === 'active' && mine.wrap ? { wrap: mine.wrap } : {}) } } : {}),
      rotateNeeded: account.rotateNeeded,
      require: false,
      migrations: {},
      ...this.#adminMe(user, account),
    };
  }

  #mayStart(user: string, json: Record<string, unknown>, reset: boolean): void {
    if (!reset) {
      if (this.accounts.has(user)) fail(409, 'exists');
      return;
    }
    if (!this.accounts.has(user)) fail(409, 'not_on');
    if (!this.freshSignIn.has(user)) fail(403, 'forbidden', 'fresh_sign_in');
    if (json['confirm'] !== 'RESET') fail(422, 'confirm');
  }

  #setup(user: string, json: Record<string, unknown>, reset: boolean) {
    this.#mayStart(user, json, reset);
    const signed = json['bundle'] as SignedBundle;
    if (!hverify(pub(signed.bundle), 'bundle', signed.bundle, signed.self) || signed.bundle.gen !== 1) fail(422, 'bad_signature', 'bundle');
    const device = json['device'] as { record: DeviceRecord; cert: HybridSig; wrap: Wrap };
    if (!hverify(pub(signed.bundle), 'device', device.record, device.cert)) fail(422, 'bad_signature', 'device.cert');
    if (reset) {
      for (const d of this.devicesOf(user).values()) d.state = 'removed';
      for (const row of this.spaces.values()) row.wraps.delete(user);
    }
    const unlocks = new Map<string, Unlock>();
    for (const unlock of json['unlocks'] as Unlock[]) unlocks.set(`${unlock.kind}/${unlock.id}`, unlock);
    if (!reset) this.#setupAdminLock(user, [...unlocks.values()]);
    this.accounts.set(user, { state: 'on', gen: 1, keyring: json['keyring'] as SealedKeyring, bundles: [signed], unlocks, rotateNeeded: false });
    this.#append(user, reset ? 'reset' : 'account', '1', signed.bundle);
    for (const unlock of unlocks.values()) this.#append(user, 'unlock-set', `${unlock.kind}/${unlock.id}`, unlockAbout(unlock));
    this.devicesOf(user).set(device.record.id, { state: 'active', record: device.record, cert: device.cert, wrap: device.wrap });
    this.#append(user, 'device-add', device.record.id, device.record);
    return { state: 'on', gen: 1 };
  }

  #rotate(user: string, json: Record<string, unknown>) {
    const account = this.#account(user);
    const signed = json['bundle'] as SignedBundle;
    const previous = account.bundles[account.bundles.length - 1]!.bundle;
    if (signed.bundle.gen !== account.gen + 1) fail(422, 'malformed', 'bundle.gen');
    if (!hverify(pub(signed.bundle), 'bundle', signed.bundle, signed.self) || !hverify(pub(previous), 'bundle-next', signed.bundle, signed.prev)) fail(422, 'bad_signature');
    const unlocks = json['unlocks'] as { kind: string; id: string; unlock: Unlock }[];
    const devices = json['devices'] as { id: string; wrap: Wrap; cert: HybridSig }[];
    const active = [...this.devicesOf(user).values()].filter((d) => d.state === 'active');
    const missingDevices = active.filter((d) => !devices.some((x) => x.id === d.record.id));
    const missingUnlocks = [...account.unlocks.keys()].filter((key) => !unlocks.some((u) => `${u.kind}/${u.id}` === key));
    if (missingDevices.length || missingUnlocks.length) fail(422, 'incomplete');
    for (const d of devices) {
      const row = this.devicesOf(user).get(d.id)!;
      if (!hverify(pub(signed.bundle), 'device', row.record, d.cert)) fail(422, 'bad_signature', 'devices.cert');
    }
    for (const d of devices) Object.assign(this.devicesOf(user).get(d.id)!, { wrap: d.wrap, cert: d.cert });
    for (const u of unlocks) account.unlocks.set(`${u.kind}/${u.id}`, u.unlock);
    account.gen += 1;
    account.keyring = json['keyring'] as SealedKeyring;
    account.bundles.push(signed);
    account.rotateNeeded = false;
    this.#append(user, 'rotate', String(account.gen), signed.bundle);
    for (const [space, people] of this.members) {
      const row = this.spaces.get(space);
      if (people.has(user) && row?.state === 'e2e') row.rotateNeeded = true;
    }
    return { gen: account.gen };
  }

  #newDevice(user: string, record: DeviceRecord) {
    if (!this.accounts.has(user)) fail(409, 'not_on');
    const existing = this.devicesOf(user).get(record.id);
    if (existing?.state === 'removed') fail(409, 'removed');
    if (!existing) this.devicesOf(user).set(record.id, { state: 'pending', record, cert: null, wrap: null });
    return { id: record.id };
  }

  #approve(user: string, id: string, json: Record<string, unknown>, caller: DeviceRow | null) {
    const target = this.devicesOf(user).get(id) ?? fail(404, 'not_found');
    if (target.state !== 'pending') fail(409, 'not_pending');
    if (!(caller?.state === 'active' || caller?.record.id === id)) fail(403, 'forbidden', 'device_required');
    const account = this.#account(user);
    const newest = account.bundles[account.bundles.length - 1]!.bundle;
    if (!hverify(pub(newest), 'device', target.record, json['cert'] as HybridSig)) fail(422, 'bad_signature');
    Object.assign(target, { state: 'active', cert: json['cert'], wrap: json['wrap'] });
    this.#append(user, 'device-add', id, target.record);
    return { approved: true };
  }

  /** Leaving (sign-out, signed by that device): removed without making the account rotate. */
  #removeDevice(user: string, id: string, leaving: boolean) {
    const row = this.devicesOf(user).get(id) ?? fail(404, 'not_found');
    const wasActive = row.state === 'active';
    row.state = 'removed';
    row.wrap = null;
    row.removedAt = Date.now();
    if (wasActive) {
      // Like the server: a device that removed itself at sign-out is logged with why 'left'.
      this.#append(user, 'device-remove', id, row.record, leaving ? 'left' : undefined);
      if (!leaving) this.#account(user).rotateNeeded = true;
    }
    return { removed: true, wasActive, left: leaving };
  }

  /** Up to logPage entries with seq > after, oldest first, and the after for the next page (null: newest). */
  #logPage(user: string, after: number): { log: LogEntry[]; logNext: number | null } {
    const all = this.log.filter((e) => e.user === user && e.seq > after);
    const log = all.slice(0, this.logPage);
    return { log, logNext: all.length > this.logPage ? log[log.length - 1]!.seq : null };
  }

  #person(user: string, after = 0) {
    const account = this.accounts.get(user);
    if (!account) return { user, state: 'off' };
    const rows = [...this.devicesOf(user).values()];
    const devices = [
      ...rows.filter((d) => d.state === 'active').map((d) => ({ record: d.record, cert: d.cert })),
      ...rows.filter((d) => d.state === 'removed' && d.cert).map((d) => ({ record: d.record, cert: d.cert, state: 'removed', removedAt: d.removedAt ?? null })),
    ];
    return { user, state: 'on', gen: account.gen, bundles: account.bundles, devices, ...this.#logPage(user, after) };
  }

  #row(space: string): SpaceRow {
    let row = this.spaces.get(space);
    if (!row) {
      row = { state: 'plain', epoch: 0, rotateNeeded: false, epochs: [], wraps: new Map() };
      this.spaces.set(space, row);
    }
    return row;
  }

  #space(user: string, space: string, before: string | null): SpaceAnswer {
    const people = this.members.get(space);
    if (!people?.has(user)) fail(403, 'not_member');
    const row = this.#row(space);
    const members = [...people!].map((u) => ({ user: u, on: this.accounts.has(u) }));
    const epochs = [...row.epochs].sort((a, b) => b.record.epoch - a.record.epoch).filter((e) => before === null || e.record.epoch < Number(before)).slice(0, 20);
    const mine = row.wraps.get(user);
    return {
      space,
      state: row.state,
      epoch: row.epoch,
      rotateNeeded: row.rotateNeeded,
      ready: members.length > 0 && members.every((m) => m.on),
      members,
      waiting: members.filter((m) => !m.on).map((m) => m.user),
      ...(mine ? { myWrap: mine } : {}),
      epochs,
    };
  }

  #epoch(user: string, space: string, json: Record<string, unknown>, caller: DeviceRow) {
    const people = this.members.get(space);
    if (!people?.has(user)) fail(403, 'not_member');
    const row = this.#row(space);
    const envelope = { record: json['record'], sig: json['sig'] } as EpochEnvelope;
    const record = envelope.record;
    const account = this.#account(user);
    const bundle = account.bundles.find((b) => b.bundle.gen === record.gen)?.bundle;
    if (!bundle || !hverify(pub(bundle), 'epoch', record, envelope.sig)) fail(422, 'bad_signature');
    if (record.space !== space || record.by !== user || record.dev !== caller.record.id || record.gen !== account.gen) fail(422, 'malformed', 'record');
    if (record.epoch !== row.epoch + 1) fail(409, 'stale_epoch');
    const on = [...people!].filter((u) => this.accounts.has(u));
    if (record.epoch === 1 && on.length !== people!.size) fail(409, 'not_ready');
    const wraps = json['wraps'] as Record<string, Wrap>;
    const missing = on.filter((u) => !wraps[u]);
    if (missing.length) fail(422, 'missing_wraps');
    row.wraps.clear();
    for (const member of on) {
      const memberAccount = this.accounts.get(member)!;
      const newest = memberAccount.bundles[memberAccount.bundles.length - 1]!.bundle;
      if (wraps[member]!.kid !== b64u(sha256(fromB64u(newest.enc)).subarray(0, 16))) fail(422, 'wrong_key', member);
      row.wraps.set(member, { epoch: record.epoch, gen: newest.gen, wrap: wraps[member]! });
    }
    const legacy = json['legacy'] as { epoch0: EpochEnvelope } | undefined;
    if (legacy) row.epochs.push(legacy.epoch0);
    row.epochs.push(envelope);
    row.epoch = record.epoch;
    row.state = 'e2e';
    row.rotateNeeded = false;
    return { space, epoch: record.epoch };
  }

  #wraps(user: string, space: string, json: Record<string, unknown>) {
    const row = this.#row(space);
    if (json['epoch'] !== row.epoch) fail(409, 'stale_epoch');
    if (row.wraps.get(user)?.epoch !== row.epoch) fail(403, 'forbidden', 'no_key');
    const filled: string[] = [];
    for (const [member, wrap] of Object.entries(json['wraps'] as Record<string, Wrap>)) {
      const account = this.accounts.get(member);
      if (!account || !this.members.get(space)?.has(member) || row.wraps.get(member)?.epoch === row.epoch) continue;
      row.wraps.set(member, { epoch: row.epoch, gen: account.gen, wrap });
      filled.push(member);
    }
    return { space, epoch: row.epoch, filled };
  }

  #grants(user: string) {
    const grants: { space: string; epoch: number; members: string[] }[] = [];
    const ready: { space: string; kind: string }[] = [];
    const rotate: string[] = [];
    for (const [space, people] of this.members) {
      if (!people.has(user)) continue;
      const row = this.#row(space);
      const on = [...people].filter((u) => this.accounts.has(u));
      if (row.state === 'plain') {
        if (on.length === people.size) ready.push({ space, kind: space.slice(0, space.indexOf(':')) });
        continue;
      }
      if (row.rotateNeeded) rotate.push(space);
      if (row.wraps.get(user)?.epoch !== row.epoch) continue;
      const waiting = on.filter((u) => row.wraps.get(u)?.epoch !== row.epoch);
      if (waiting.length) grants.push({ space, epoch: row.epoch, members: waiting });
    }
    return { grants, ready, rotate };
  }
}
