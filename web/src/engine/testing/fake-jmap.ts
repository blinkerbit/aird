// A small JMAP server in memory, for tests: the Aird gateway's session, and
// get, changes, query, queryChanges and set for any object type, with states,
// back-references, uploads and downloads. Tests change data "as someone else"
// with put/patch/remove, and make the next requests fail with failNext.
//
//   const server = new FakeJmap();
//   server.put('Mailbox', [{ id: 'inbox', name: 'Inbox', role: 'inbox' }]);
//   const engine = startTestEngine({ server });
import { headerFormProblem } from './header-forms';
import { containerMatches, emailMatches } from '../jmap/filter';
import { CAPABILITIES } from '../jmap/types';
import type { Invocation, JmapSession } from '../jmap/types';
import { stableJson } from '../keys';
import { applyPatch } from '../patch';

type Rec = Record<string, unknown> & { id: string };
type Args = Record<string, unknown>;

interface Change {
  readonly state: number;
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly destroyed: readonly string[];
}

interface TypeStore {
  records: Map<string, Rec>;
  state: number;
  log: Change[];
}

export type FailMode =
  | 'offline'
  /** A login page, as Authentik answers a signed-out request. */
  | 'login'
  | { readonly status: number; readonly body?: unknown; readonly headers?: Readonly<Record<string, string>> };

export interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  readonly body: unknown;
  readonly headers: Headers;
}

export type FakeRoute = (request: FakeRequest) => unknown;

export interface FakeJmapOptions {
  readonly accountId?: string;
  readonly username?: string;
  readonly maxCallsInRequest?: number;
  readonly maxObjectsInGet?: number;
  readonly maxObjectsInSet?: number;
  /**
   * false: a JMAP server that isn't Stalwart. Its session lists no
   * urn:stalwart:jmap, so the engine refuses x: methods (x:CalendarSettings)
   * without asking. Default true, as behind Aird's gateway.
   */
  readonly stalwart?: boolean;
}

const MATCHERS: Readonly<Record<string, (record: Rec, filter: unknown) => boolean | undefined>> = {
  Email: emailMatches,
  Mailbox: containerMatches,
  Calendar: containerMatches,
  AddressBook: containerMatches,
};

/** A JMAP method error (the server answers ['error', { type, description? }, callId]). */
class MethodError extends Error {
  constructor(
    readonly type: string,
    readonly description?: string,
  ) {
    super(type);
  }
}

function urlOf(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://aird.test');
  return new URL(input instanceof URL ? input.href : input.url, 'http://aird.test');
}

function pick(record: Rec, properties: readonly string[] | null): Args {
  if (!properties) return { ...record };
  const out: Args = { id: record.id };
  for (const property of properties) if (property in record) out[property] = record[property];
  return out;
}

interface ChangeSets {
  readonly created: Set<string>;
  readonly updated: Set<string>;
  readonly destroyed: Set<string>;
}

const changeSize = (change: Change) => change.created.length + change.updated.length + change.destroyed.length;

/** Fold one logged change into what /changes reports (created then destroyed is nothing). */
function addChange(sets: ChangeSets, change: Change): void {
  for (const id of change.created) sets.created.add(id);
  for (const id of change.updated) if (!sets.created.has(id)) sets.updated.add(id);
  for (const id of change.destroyed) {
    if (sets.created.delete(id)) continue;
    sets.updated.delete(id);
    sets.destroyed.add(id);
  }
}

/** Created, updated, … as JMAP sends them: null when empty. */
const orNull = (map: Args): Args | null => (Object.keys(map).length ? map : null);

function json(body: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** RFC 6901 pointer with JMAP's "*" for "every item of this array". */
function pointer(value: unknown, path: string): unknown {
  const parts = path.split('/').slice(1);
  const walk = (node: unknown, at: number): unknown => {
    if (at >= parts.length) return node;
    const part = parts[at] ?? '';
    if (part === '*' && Array.isArray(node)) return node.flatMap((item) => walk(item, at + 1) as unknown[]);
    if (node && typeof node === 'object') return walk((node as Args)[part.replaceAll('~1', '/').replaceAll('~0', '~')], at + 1);
    return undefined;
  };
  return walk(value, 0);
}

function compare(a: Rec, b: Rec, sort: readonly Args[]): number {
  for (const comparator of sort) {
    const property = String(comparator.property);
    const x = a[property];
    const y = b[property];
    if (x === y) continue;
    const order = (x ?? '') < (y ?? '') ? -1 : 1;
    return comparator.isAscending === false ? -order : order;
  }
  return a.id < b.id ? -1 : Number(a.id > b.id);
}

/** What a text filter searches: subject, name (a string or JSContact's name.full) and email addresses. */
function searchText(record: Rec): string {
  const parts: unknown[] = [record.subject, record.name];
  const name = record.name;
  if (name && typeof name === 'object') parts.push((name as Args).full);
  const emails = record.emails;
  if (emails && typeof emails === 'object') for (const email of Object.values(emails as Args)) parts.push((email as Args | null)?.address);
  return parts.filter((part): part is string => typeof part === 'string').join(' ').toLowerCase();
}

/** Stalwart refuses the whole call when one asked-for header has a form RFC 8621 doesn't allow for it. */
function checkHeaderForms(args: Args): void {
  for (const key of ['properties', 'bodyProperties'] as const) {
    const asked = args[key];
    if (!Array.isArray(asked)) continue;
    for (const property of asked) {
      const problem = typeof property === 'string' ? headerFormProblem(property) : null;
      if (problem) throw new MethodError('invalidArguments', `${key}: ${String(property)}: ${problem}`);
    }
  }
}

/** An Email to create that sets a header in a form its header doesn't take is refused (invalidProperties). */
function badHeaderKeys(email: Args): Args | undefined {
  const bad = Object.keys(email).filter((key) => headerFormProblem(key) !== null);
  if (!bad.length) return undefined;
  return { type: 'invalidProperties', properties: bad, description: bad.map((key) => `${key}: ${headerFormProblem(key) ?? ''}`).join('; ') };
}

/** Methods Stalwart 1.2.2 doesn't have (asked on staging, 2026-12-10): they answer unknownMethod. */
const MISSING_METHODS: ReadonlySet<string> = new Set([
  'Thread/query',
  'Thread/queryChanges',
  'Thread/set',
  'Identity/query',
  'Identity/queryChanges',
  'VacationResponse/changes',
  'VacationResponse/query',
  'VacationResponse/queryChanges',
  'ParticipantIdentity/query',
  'ParticipantIdentity/queryChanges',
  'Calendar/queryChanges',
  'AddressBook/queryChanges',
  'SieveScript/changes',
  'SieveScript/queryChanges',
]);

export class FakeJmap {
  readonly accountId: string;
  readonly username: string;
  /** Every JMAP request, for asserting on batching. */
  readonly requests: { readonly using: readonly string[]; readonly methodCalls: readonly Invocation[] }[] = [];
  readonly #types = new Map<string, TypeStore>();
  readonly #failures: FailMode[] = [];
  readonly #methodFailures = new Map<string, Args>();
  /** `${type} ${id}` to the SetError the next /set of it gets. */
  readonly #refusals = new Map<string, Args>();
  readonly #snapshots = new Map<string, string[]>();
  readonly #routes = new Map<string, FakeRoute>();
  readonly #blobs = new Map<string, Blob>();
  readonly #limits: { maxCallsInRequest: number; maxObjectsInGet: number; maxObjectsInSet: number };
  /** Stalwart's own capability, listed per account only (none for another server). */
  readonly #own: readonly string[];
  #nextId = 1;

  constructor(options: FakeJmapOptions = {}) {
    this.accountId = options.accountId ?? 'a1';
    this.username = options.username ?? 'ana';
    this.#limits = {
      maxCallsInRequest: options.maxCallsInRequest ?? 16,
      maxObjectsInGet: options.maxObjectsInGet ?? 500,
      maxObjectsInSet: options.maxObjectsInSet ?? 500,
    };
    this.#own = options.stalwart === false ? [] : [CAPABILITIES.stalwart];
  }

  /** The fetch to give the engine. */
  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    await Promise.resolve();
    const url = urlOf(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const failure = this.#failures.shift();
    if (failure === 'offline') throw new TypeError('Failed to fetch');
    if (failure === 'login') {
      return new Response('<!doctype html><title>Sign in</title>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (failure) return json(failure.body ?? { error: 'internal' }, failure.status, failure.headers);
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body;
    const headers = new Headers(init.headers);
    return this.#route(method, url, body, headers);
  };

  /**
   * Laid out as Stalwart 1.2.2's behind the gateway (web/tests/fixtures/jmap/session.json):
   * Stalwart lists its own capability (urn:stalwart:jmap, the x: methods) and
   * principals:owner per account only.
   */
  session(): JmapSession {
    const caps = [
      CAPABILITIES.mail,
      'urn:ietf:params:jmap:mail:share',
      CAPABILITIES.submission,
      CAPABILITIES.contacts,
      CAPABILITIES.calendars,
      'urn:ietf:params:jmap:calendars:parse',
      CAPABILITIES.principals,
      'urn:ietf:params:jmap:principals:availability',
      CAPABILITIES.blob,
      CAPABILITIES.vacation,
      CAPABILITIES.sieve,
      CAPABILITIES.quota,
    ];
    const capabilities: Record<string, unknown> = {
      [CAPABILITIES.core]: { ...this.#limits, maxSizeUpload: 50_000_000, maxConcurrentUpload: 4, maxConcurrentRequests: 4, maxSizeRequest: 10_000_000, collationAlgorithms: [] },
      [CAPABILITIES.gateway]: { ...this.#limits, maxSizeRequest: 10_000_000, maxSizeUpload: 50_000_000, maxConcurrentUpload: 4, requestsPerMinute: 600 },
    };
    for (const cap of caps) capabilities[cap] = {};
    return {
      capabilities,
      accounts: {
        [this.accountId]: {
          name: `${this.username}@example.com`,
          isPersonal: true,
          isReadOnly: false,
          accountCapabilities: Object.fromEntries([...caps, ...this.#own, 'urn:ietf:params:jmap:principals:owner'].map((cap) => [cap, {}])),
        },
      },
      primaryAccounts: Object.fromEntries([...caps, ...this.#own].map((cap) => [cap, this.accountId])),
      username: this.username,
      apiUrl: '/api/mail/jmap',
      downloadUrl: '/api/mail/download/{accountId}/{blobId}/{name}?accept={type}',
      uploadUrl: '/api/mail/upload/{accountId}/',
      state: 's1',
    };
  }

  // ---- data, as someone else changes it ---------------------------------------

  put(type: string, records: readonly (Args & { id: string })[]): void {
    const store = this.#store(type);
    const created: string[] = [];
    const updated: string[] = [];
    for (const record of records) {
      (store.records.has(record.id) ? updated : created).push(record.id);
      store.records.set(record.id, { ...record });
    }
    this.#bump(store, created, updated, []);
  }

  patch(type: string, id: string, patch: Args): void {
    const store = this.#store(type);
    const record = store.records.get(id);
    if (!record) throw new Error(`No ${type} ${id}`);
    store.records.set(id, applyPatch(record, patch));
    this.#bump(store, [], [id], []);
  }

  remove(type: string, ids: readonly string[]): void {
    const store = this.#store(type);
    for (const id of ids) store.records.delete(id);
    this.#bump(store, [], [], ids);
  }

  get(type: string, id: string): Rec | undefined {
    return this.#store(type).records.get(id);
  }

  all(type: string): Rec[] {
    return [...this.#store(type).records.values()];
  }

  state(type: string): string {
    return String(this.#store(type).state);
  }

  /** Forget change history: the next /changes and /queryChanges can't be answered. */
  forgetHistory(type: string): void {
    this.#store(type).log = [];
    for (const key of [...this.#snapshots.keys()]) if (key.startsWith(`${type}|`)) this.#snapshots.delete(key);
  }

  // ---- failures and other routes -------------------------------------------

  /** The next requests fail like this, in order. */
  failNext(...modes: FailMode[]): void {
    this.#failures.push(...modes);
  }

  /** The next call of `method` answers this JMAP error. */
  failMethod(method: string, type: string, description?: string): void {
    this.#methodFailures.set(method, { type, ...(description ? { description } : {}) });
  }

  /** The next /set of this record (or creation id) refuses it with this SetError type. */
  refuse(type: string, id: string, errorType: string, description?: string): void {
    this.#refusals.set(`${type} ${id}`, { type: errorType, ...(description ? { description } : {}) });
  }

  /** Answer `method path` with the handler's result (JSON); throw a Response to answer that instead. */
  route(method: string, path: string, handler: FakeRoute): void {
    this.#routes.set(`${method.toUpperCase()} ${path}`, handler);
  }

  // ---- inside --------------------------------------------------------------

  #store(type: string): TypeStore {
    let store = this.#types.get(type);
    if (!store) {
      store = { records: new Map(), state: 1, log: [] };
      this.#types.set(type, store);
    }
    return store;
  }

  #bump(store: TypeStore, created: readonly string[], updated: readonly string[], destroyed: readonly string[]): void {
    if (!created.length && !updated.length && !destroyed.length) return;
    store.state += 1;
    store.log.push({ state: store.state, created, updated, destroyed });
  }

  async #route(method: string, url: URL, body: unknown, headers: Headers): Promise<Response> {
    const custom = this.#routes.get(`${method} ${url.pathname}`);
    if (!custom) return this.#mail(method, url, body, headers);
    try {
      return json(await custom({ method, url, body, headers }));
    } catch (thrown) {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    }
  }

  #mail(method: string, url: URL, body: unknown, headers: Headers): Response {
    if (url.pathname === '/api/mail/jmap' && method === 'GET') return json(this.session());
    if (url.pathname === '/api/mail/jmap' && method === 'POST') {
      if (!headers.get('X-XSRFToken')) return json({ error: 'xsrf_stale' }, 403);
      return this.#request(body as { using: string[]; methodCalls: Invocation[] });
    }
    const upload = /^\/api\/mail\/upload\/([^/]+)\/$/.exec(url.pathname);
    if (upload && method === 'POST') {
      const blob = body instanceof Blob ? body : new Blob([String(body)]);
      const blobId = `blob${this.#nextId++}`;
      this.#blobs.set(blobId, blob);
      return json({ accountId: upload[1], blobId, type: headers.get('Content-Type') ?? blob.type, size: blob.size });
    }
    const download = /^\/api\/mail\/download\/([^/]+)\/([^/]+)\//.exec(url.pathname);
    if (download && method === 'GET') {
      const blob = this.#blobs.get(download[2] ?? '');
      if (!blob) return json({ error: 'not_found' }, 404);
      return new Response(blob, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(blob.size) } });
    }
    return json({ error: 'not_found' }, 404);
  }

  #request(request: { using: string[]; methodCalls: Invocation[] }): Response {
    this.requests.push({ using: request.using, methodCalls: request.methodCalls });
    if (request.methodCalls.length > this.#limits.maxCallsInRequest) {
      return json({ type: 'urn:ietf:params:jmap:error:limit', limit: 'maxCallsInRequest', status: 400 }, 400);
    }
    const responses: Invocation[] = [];
    for (const [name, rawArgs, callId] of request.methodCalls) {
      const args = this.#resolve(rawArgs, responses);
      const failure = this.#methodFailures.get(name);
      if (failure) {
        this.#methodFailures.delete(name);
        responses.push(['error', failure, callId]);
        continue;
      }
      if (!args) {
        responses.push(['error', { type: 'invalidResultReference' }, callId]);
        continue;
      }
      try {
        responses.push([name, this.#call(name, args), callId]);
      } catch (error) {
        if (!(error instanceof MethodError)) throw error;
        responses.push(['error', { type: error.type, ...(error.description ? { description: error.description } : {}) }, callId]);
      }
    }
    return json({ methodResponses: responses, sessionState: 's1' });
  }

  /** Replace '#name' arguments with the referenced results. */
  #resolve(args: Readonly<Args>, responses: readonly Invocation[]): Args | null {
    const out: Args = {};
    for (const [key, value] of Object.entries(args)) {
      if (!key.startsWith('#')) {
        out[key] = value;
        continue;
      }
      const ref = value as { resultOf: string; name: string; path: string };
      const source = responses.find((item) => item[2] === ref.resultOf && item[0] === ref.name);
      if (!source) return null;
      out[key.slice(1)] = pointer(source[1], ref.path);
    }
    return out;
  }

  #call(name: string, args: Args): Args {
    const [type = '', verb = ''] = name.split('/');
    if (name === 'Core/echo') return args;
    if (MISSING_METHODS.has(name)) throw new MethodError('unknownMethod');
    if (type === 'Email' && (verb === 'get' || verb === 'parse')) checkHeaderForms(args);
    if (name.startsWith('x:') && !this.#own.length) throw new MethodError('unknownMethod');
    const store = this.#store(type);
    switch (verb) {
      case 'get':
        return this.#get(type, store, args);
      case 'changes':
        return this.#changes(store, args);
      case 'query':
        return this.#query(type, store, args);
      case 'queryChanges':
        return this.#queryChanges(type, store, args);
      case 'set':
        return this.#set(type, store, args);
      default:
        throw new MethodError('unknownMethod');
    }
  }

  #get(_type: string, store: TypeStore, args: Args): Args {
    const ids = Array.isArray(args.ids) ? (args.ids as string[]) : [...store.records.keys()];
    const properties = Array.isArray(args.properties) ? (args.properties as string[]) : null;
    const list: Args[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const record = store.records.get(id);
      if (!record) {
        notFound.push(id);
        continue;
      }
      list.push(pick(record, properties));
    }
    return { accountId: args.accountId, state: String(store.state), list, notFound };
  }

  #changes(store: TypeStore, args: Args): Args {
    const since = Number(args.sinceState);
    const max = typeof args.maxChanges === 'number' ? args.maxChanges : Infinity;
    const first = store.log[0];
    const known = Number.isFinite(since) && since <= store.state;
    if (!known || (since < store.state && (!first || first.state > since + 1))) throw new MethodError('cannotCalculateChanges');
    const sets: ChangeSets = { created: new Set(), updated: new Set(), destroyed: new Set() };
    let newState = since;
    let count = 0;
    for (const change of store.log.filter((item) => item.state > since)) {
      if (count > 0 && count + changeSize(change) > max) break;
      addChange(sets, change);
      count += changeSize(change);
      newState = change.state;
    }
    return {
      accountId: args.accountId,
      oldState: String(since),
      newState: String(newState),
      hasMoreChanges: newState < store.state,
      created: [...sets.created],
      updated: [...sets.updated],
      destroyed: [...sets.destroyed],
    };
  }

  #results(type: string, store: TypeStore, args: Args): string[] {
    const matcher = MATCHERS[type];
    const filter = args.filter ?? null;
    const text = filter && typeof filter === 'object' && 'text' in filter ? String((filter as Args).text).toLowerCase() : null;
    let list = [...store.records.values()].filter((record) => {
      if (text === null) return !matcher || matcher(record, filter) !== false;
      return searchText(record).includes(text);
    });
    list.sort((a, b) => compare(a, b, Array.isArray(args.sort) ? (args.sort as Args[]) : []));
    if (args.collapseThreads === true) {
      const seen = new Set<unknown>();
      list = list.filter((record) => {
        if (seen.has(record.threadId)) return false;
        seen.add(record.threadId);
        return true;
      });
    }
    return list.map((record) => record.id);
  }

  #queryKey(type: string, args: Args, state: number): string {
    return `${type}|${stableJson({ filter: args.filter ?? null, sort: args.sort ?? null, collapseThreads: args.collapseThreads ?? false })}|${state}`;
  }

  #query(type: string, store: TypeStore, args: Args): Args {
    const ids = this.#results(type, store, args);
    this.#snapshots.set(this.#queryKey(type, args, store.state), ids);
    const position = typeof args.position === 'number' ? args.position : 0;
    const limit = typeof args.limit === 'number' ? args.limit : ids.length;
    return {
      accountId: args.accountId,
      queryState: String(store.state),
      canCalculateChanges: true,
      position,
      ids: ids.slice(position, position + limit),
      ...(args.calculateTotal ? { total: ids.length } : {}),
    };
  }

  #queryChanges(type: string, store: TypeStore, args: Args): Args {
    const old = this.#snapshots.get(this.#queryKey(type, args, Number(args.sinceQueryState)));
    if (!old) throw new MethodError('cannotCalculateChanges');
    const ids = this.#results(type, store, args);
    this.#snapshots.set(this.#queryKey(type, args, store.state), ids);
    const before = new Set(old);
    const now = new Set(ids);
    return {
      accountId: args.accountId,
      oldQueryState: String(args.sinceQueryState),
      newQueryState: String(store.state),
      removed: old.filter((id) => !now.has(id)),
      added: ids.map((id, index) => ({ id, index })).filter(({ id }) => !before.has(id)),
      ...(args.calculateTotal ? { total: ids.length } : {}),
    };
  }

  #set(type: string, store: TypeStore, args: Args): Args {
    const oldState = String(store.state);
    const create = Object.entries((args.create as Args | null) ?? {});
    const update = Object.entries((args.update as Args | null) ?? {});
    const destroy = (args.destroy as string[] | null) ?? [];
    if (create.length + update.length + destroy.length > this.#limits.maxObjectsInSet) throw new MethodError('requestTooLarge');
    if (typeof args.ifInState === 'string' && args.ifInState !== oldState) throw new MethodError('stateMismatch');
    const refused = (id: string): Args | undefined => {
      const error = this.#refusals.get(`${type} ${id}`);
      this.#refusals.delete(`${type} ${id}`);
      return error;
    };
    const created: Args = {};
    const notCreated: Args = {};
    const createdIds: string[] = [];
    for (const [creationId, value] of create) {
      const error = refused(creationId) ?? (type === 'Email' ? badHeaderKeys(value as Args) : undefined);
      if (error) {
        notCreated[creationId] = error;
        continue;
      }
      const id = `${type.toLowerCase()}${this.#nextId++}`;
      store.records.set(id, { ...(value as Args), id });
      created[creationId] = { id };
      createdIds.push(id);
    }
    const updated: Args = {};
    const notUpdated: Args = {};
    for (const [id, patch] of update) {
      const record = store.records.get(id);
      const error = refused(id);
      if (error) notUpdated[id] = error;
      else if (record) {
        store.records.set(id, applyPatch(record, patch as Args));
        updated[id] = null;
      } else notUpdated[id] = { type: 'notFound' };
    }
    const destroyed = destroy.filter((id) => store.records.delete(id));
    const notDestroyed: Args = Object.fromEntries(destroy.filter((id) => !destroyed.includes(id)).map((id): [string, unknown] => [id, { type: 'notFound' }]));
    this.#bump(store, createdIds, Object.keys(updated), destroyed);
    return {
      accountId: args.accountId,
      oldState,
      newState: String(store.state),
      created: orNull(created),
      updated: orNull(updated),
      destroyed: destroyed.length ? destroyed : null,
      notCreated: orNull(notCreated),
      notUpdated: orNull(notUpdated),
      notDestroyed: orNull(notDestroyed),
    };
  }
}
