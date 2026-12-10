// The JMAP client. Calls made in the same moment go out as one request:
//
//   const q = jmap.call('Email/query', { accountId, filter, limit: 50 });
//   const s = jmap.call('Mailbox/get', { accountId, ids: null });
//   await Promise.all([q, s]);                       // one POST
//
// A batch keeps calls together, so one can use another's result:
//
//   const batch = jmap.batch();
//   const q = batch.call('Email/query', { accountId, filter });
//   const g = batch.call('Email/get', { accountId, '#ids': q.ref('/ids') });
//
// Limits come from the session (the gateway lowers them to its own): requests
// hold at most maxCallsInRequest calls, and a lone /get or /set over
// maxObjectsInGet or maxObjectsInSet is split into several calls whose results
// are merged. At most maxConcurrentRequests requests are out at once. A 429, or
// Stalwart's "too many requests at once", waits (Retry-After, else 1, 2, 4 s) and
// tries again.
import { EngineError } from '../errors';
import { errorFromResponse } from '../http';
import type { Http } from '../http';
import { capabilityFor, CAPABILITIES, coreLimits } from './types';
import type { CoreLimits, Invocation, JmapResponse, JmapSession, ResultReference, UploadResult } from './types';

type Args = Readonly<Record<string, unknown>>;

export interface JmapClientOptions {
  readonly http: Http;
  /** Where the session is. Default '/api/mail/jmap'. */
  readonly sessionUrl?: string;
  /** Told about every newly loaded session (to remember it for offline starts). */
  readonly onSession?: (session: JmapSession) => void;
  /** Tries after a 429. Default 3. */
  readonly maxRetries?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Upload with XMLHttpRequest when progress is wanted (fetch can't report it). Default: when available. */
  readonly xhrUploads?: boolean;
}

export interface TransferOptions {
  readonly onProgress?: (loaded: number, total: number | null) => void;
  readonly signal?: AbortSignal;
}

/** One method call. Await it for its result's arguments. */
export class JmapCall<R = Args> implements PromiseLike<R> {
  readonly #promise: Promise<R>;
  /** Every response to it: some methods answer twice (EmailSubmission/set with onSuccessUpdateEmail). */
  responses: readonly Invocation[] = [];

  /** `promise` must already be marked handled (see JmapBatch.call). */
  constructor(
    readonly id: string,
    readonly method: string,
    promise: Promise<R>,
  ) {
    this.#promise = promise;
  }

  /** A reference to this call's result, for another call in the same batch. */
  ref(path: string, name: string = this.method): ResultReference {
    return { resultOf: this.id, name, path };
  }

  then<A = R, B = never>(
    onfulfilled?: ((value: R) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#promise.then(onfulfilled, onrejected);
  }
}

interface Pending {
  readonly id: string;
  readonly method: string;
  readonly args: Args;
  readonly call: JmapCall<Args>;
  resolve(value: Args): void;
  reject(error: EngineError): void;
}

/** What goes out together: one batch, or one piece of a split call. */
interface Unit {
  readonly invocations: Invocation[];
  deliver(responses: ReadonlyMap<string, Invocation[]>): void;
  fail(error: EngineError): void;
}

export function jmapMethodError(args: Args | undefined, method?: string): EngineError {
  const type = typeof args?.type === 'string' ? args.type : 'serverFail';
  const description = typeof args?.description === 'string' ? args.description : undefined;
  if (type === 'cannotCalculateChanges') {
    return new EngineError({ code: 'cannot_calculate_changes', jmapType: type, message: description ?? 'Changes are too old to replay.' });
  }
  return new EngineError({ code: 'jmap', jmapType: type, message: description ?? `${method ?? 'JMAP'}: ${type}` });
}

export class JmapBatch {
  readonly calls: Pending[] = [];
  #queued = false;

  constructor(private readonly client: JmapClient) {}

  call<R = Args>(method: string, args: Args): JmapCall<R> {
    let resolve!: (value: Args) => void;
    let reject!: (error: EngineError) => void;
    const promise = new Promise<Args>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Callers may await only some calls of a batch; the rest must not be reported as unhandled.
    promise.catch(() => undefined);
    const id = this.client.nextCallId();
    const call = new JmapCall<Args>(id, method, promise);
    this.calls.push({ id, method, args, call, resolve, reject });
    if (!this.#queued) {
      this.#queued = true;
      this.client.enqueue(this);
    }
    return call as unknown as JmapCall<R>;
  }
}

function groupResponses(response: JmapResponse): Map<string, Invocation[]> {
  const byId = new Map<string, Invocation[]>();
  for (const invocation of response.methodResponses) {
    const list = byId.get(invocation[2]);
    if (list) list.push(invocation);
    else byId.set(invocation[2], [invocation]);
  }
  return byId;
}

function settle(pending: Pending, responses: readonly Invocation[] | undefined): void {
  pending.call.responses = responses ?? [];
  const first = responses?.[0];
  if (!first) {
    pending.reject(new EngineError({ code: 'invalid', message: `No response to ${pending.method}.` }));
    return;
  }
  if (first[0] === 'error') {
    pending.reject(jmapMethodError(first[1], pending.method));
    return;
  }
  pending.resolve((responses.find((item) => item[0] === pending.method) ?? first)[1]);
}

function batchUnit(calls: readonly Pending[]): Unit {
  return {
    invocations: calls.map((p) => [p.method, p.args, p.id] as const),
    deliver: (responses) => {
      for (const pending of calls) settle(pending, responses.get(pending.id));
    },
    fail: (error) => {
      for (const pending of calls) pending.reject(error);
    },
  };
}

/** Results of a split call's pieces, merged as one result. */
function mergeResults(method: string, parts: readonly Args[]): Args {
  const first = parts[0] ?? {};
  if (method.endsWith('/get')) {
    return {
      ...first,
      list: parts.flatMap((part) => (part.list as unknown[] | undefined) ?? []),
      notFound: parts.flatMap((part) => (part.notFound as unknown[] | undefined) ?? []),
    };
  }
  const merged: Record<string, unknown> = { ...first, newState: parts.at(-1)?.newState ?? first.newState };
  for (const key of ['created', 'updated', 'notCreated', 'notUpdated', 'notDestroyed']) {
    const objects = parts.map((part) => part[key]).filter((value): value is Record<string, unknown> => Boolean(value));
    merged[key] = objects.length ? Object.assign({}, ...objects) : null;
  }
  merged.destroyed = parts.flatMap((part) => (part.destroyed as unknown[] | undefined) ?? []);
  return merged;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

type SetOp = readonly [kind: 'create' | 'update' | 'destroy', key: string, value: unknown];

function setPiece(args: Args, ops: readonly SetOp[]): Args {
  const create: Record<string, unknown> = {};
  const update: Record<string, unknown> = {};
  const destroy: string[] = [];
  for (const [kind, key, value] of ops) {
    if (kind === 'create') create[key] = value;
    else if (kind === 'update') update[key] = value;
    else destroy.push(key);
  }
  return {
    ...args,
    create: Object.keys(create).length ? create : null,
    update: Object.keys(update).length ? update : null,
    destroy: destroy.length ? destroy : null,
  };
}

/** Pieces of a /get or /set too big for one call, or null when it fits. */
function splitArgs(method: string, args: Args, limits: CoreLimits): Args[] | null {
  if (method.endsWith('/get')) {
    const ids = Array.isArray(args.ids) ? (args.ids as unknown[]) : null;
    if (!ids || ids.length <= limits.maxObjectsInGet) return null;
    return chunks(ids, limits.maxObjectsInGet).map((piece) => ({ ...args, ids: piece }));
  }
  if (!method.endsWith('/set')) return null;
  const ops: SetOp[] = [
    ...Object.entries((args.create as Record<string, unknown> | null | undefined) ?? {}).map(([key, value]): SetOp => ['create', key, value]),
    ...Object.entries((args.update as Record<string, unknown> | null | undefined) ?? {}).map(([key, value]): SetOp => ['update', key, value]),
    ...((args.destroy as string[] | null | undefined) ?? []).map((id): SetOp => ['destroy', id, null]),
  ];
  if (ops.length <= limits.maxObjectsInSet) return null;
  return chunks(ops, limits.maxObjectsInSet).map((piece) => setPiece(args, piece));
}

function splitUnits(pending: Pending, pieces: readonly Args[]): Unit[] {
  const results: (Args | undefined)[] = pieces.map(() => undefined);
  let failed = false;
  let left = pieces.length;
  const fail = (error: EngineError) => {
    if (failed) return;
    failed = true;
    pending.reject(error);
  };
  return pieces.map((args, index) => {
    const id = `${pending.id}.${index}`;
    return {
      invocations: [[pending.method, args, id] as const],
      deliver: (responses) => {
        const first = responses.get(id)?.[0];
        if (!first || first[0] === 'error') {
          fail(first ? jmapMethodError(first[1], pending.method) : new EngineError({ code: 'invalid', message: `No response to ${pending.method}.` }));
          return;
        }
        results[index] = first[1];
        left -= 1;
        if (left === 0 && !failed) pending.resolve(mergeResults(pending.method, results as Args[]));
      },
      fail,
    };
  });
}

/** Units into requests of at most `max` calls; a unit never spans two requests. */
function pack(units: readonly Unit[], max: number): Unit[][] {
  const requests: Unit[][] = [];
  let current: Unit[] = [];
  let size = 0;
  for (const unit of units) {
    if (current.length && size + unit.invocations.length > max) {
      requests.push(current);
      current = [];
      size = 0;
    }
    current.push(unit);
    size += unit.invocations.length;
  }
  if (current.length) requests.push(current);
  return requests;
}

/**
 * Whether the server offers the method: its capability is in the session, or
 * in the capabilities of the account it acts on. Stalwart lists its own
 * (urn:stalwart:jmap, for the x: methods such as x:CalendarSettings) only per account.
 */
function offered(session: JmapSession, method: string, args: Args): boolean {
  const capability = capabilityFor(method);
  if (!capability) return false;
  if (capability in session.capabilities) return true;
  const accountId = args.accountId;
  return typeof accountId === 'string' && capability in (session.accounts[accountId]?.accountCapabilities ?? {});
}

function usingFor(methodCalls: readonly Invocation[]): string[] {
  const using = new Set<string>([CAPABILITIES.core]);
  for (const [method] of methodCalls) {
    const capability = capabilityFor(method);
    if (capability) using.add(capability);
  }
  return [...using];
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Gate {
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  async run<T>(limit: number, work: () => Promise<T>): Promise<T> {
    // A finished run hands its slot straight to the next in line, so a newcomer
    // can never slip in between and go over the limit.
    if (this.#active >= limit) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#active += 1;
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active -= 1;
    }
  }
}

function xhrUpload(url: string, blob: Blob, xsrf: string, options: TransferOptions): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('X-XSRFToken', xsrf);
    xhr.upload.onprogress = (event) => options.onProgress?.(event.loaded, event.lengthComputable ? event.total : blob.size);
    xhr.onerror = () => reject(new EngineError({ code: 'offline', message: 'No connection.' }));
    xhr.onabort = () => reject(new EngineError({ code: 'aborted', message: 'Stopped.' }));
    xhr.onload = () => {
      const type = xhr.getResponseHeader('Content-Type') ?? '';
      // XHR follows redirects: a login page here means the session ended.
      if (/\btext\/html\b/i.test(type)) {
        reject(new EngineError({ code: 'auth_expired', status: xhr.status, message: 'Signed out.' }));
      } else if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadResult);
        } catch {
          reject(new EngineError({ code: 'invalid', message: 'The upload answer is not JSON.' }));
        }
      } else {
        void errorFromResponse(new Response(xhr.responseText, { status: xhr.status, headers: { 'Content-Type': type } })).then(reject, reject);
      }
    };
    options.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

export class JmapClient {
  #session: JmapSession | null = null;
  #sessionLoad: Promise<JmapSession> | null = null;
  #stale = false;
  #queue: JmapBatch[] = [];
  #scheduled = false;
  #seq = 0;
  readonly #uploads = new Gate();
  readonly #requests = new Gate();

  constructor(private readonly options: JmapClientOptions) {}

  /** The last session seen, if any (may be a remembered one). */
  get currentSession(): JmapSession | null {
    return this.#session;
  }

  /** Start from a remembered session; a fresh one is loaded on first use. */
  useSession(session: JmapSession): void {
    this.#session ??= session;
    this.#stale = true;
  }

  session(force = false): Promise<JmapSession> {
    if (this.#session && !this.#stale && !force) return Promise.resolve(this.#session);
    this.#sessionLoad ??= this.options.http
      .get<JmapSession>(this.options.sessionUrl ?? '/api/mail/jmap')
      .then((session) => {
        this.#session = session;
        this.#stale = false;
        this.options.onSession?.(session);
        return session;
      })
      .finally(() => {
        this.#sessionLoad = null;
      });
    return this.#sessionLoad;
  }

  call<R = Args>(method: string, args: Args): JmapCall<R> {
    return this.batch().call<R>(method, args);
  }

  batch(): JmapBatch {
    return new JmapBatch(this);
  }

  /** @internal Unique call id. */
  nextCallId(): string {
    this.#seq += 1;
    return `c${this.#seq}`;
  }

  /** @internal A batch got its first call: send it with everything else from this moment. */
  enqueue(batch: JmapBatch): void {
    this.#queue.push(batch);
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => void this.#flush());
  }

  async #flush(): Promise<void> {
    this.#scheduled = false;
    const batches = this.#queue.splice(0);
    let session: JmapSession;
    try {
      session = await this.session();
    } catch (error) {
      const failure = EngineError.from(error);
      for (const batch of batches) for (const pending of batch.calls) pending.reject(failure);
      return;
    }
    const limits = coreLimits(session);
    const units: Unit[] = [];
    for (const batch of batches) units.push(...this.#units(batch.calls, session, limits));
    await Promise.all(pack(units, limits.maxCallsInRequest).map((request) => this.#send(session, request)));
  }

  #units(calls: readonly Pending[], session: JmapSession, limits: CoreLimits): Unit[] {
    const missing = calls.find((pending) => !offered(session, pending.method, pending.args));
    if (missing) {
      const error = new EngineError({ code: 'jmap', jmapType: 'unknownMethod', message: `${missing.method} isn't available here.` });
      for (const pending of calls) pending.reject(error);
      return [];
    }
    const only = calls.length === 1 ? calls[0] : undefined;
    const pieces = only ? splitArgs(only.method, only.args, limits) : null;
    return only && pieces ? splitUnits(only, pieces) : [batchUnit(calls)];
  }

  async #send(session: JmapSession, units: readonly Unit[]): Promise<void> {
    const methodCalls = units.flatMap((unit) => unit.invocations);
    let response: JmapResponse;
    try {
      response = await this.#post(session, { using: usingFor(methodCalls), methodCalls });
    } catch (error) {
      const failure = EngineError.from(error);
      for (const unit of units) unit.fail(failure);
      return;
    }
    // The server's session moved on (new account, new limits): reload it before the next request.
    if (response.sessionState && response.sessionState !== session.state) this.#stale = true;
    const byId = groupResponses(response);
    for (const unit of units) unit.deliver(byId);
  }

  /** POST one request, waiting out the server's rate limit a few times. */
  async #post(session: JmapSession, body: { readonly using: readonly string[]; readonly methodCalls: readonly Invocation[] }): Promise<JmapResponse> {
    const maxRetries = this.options.maxRetries ?? 3;
    const most = coreLimits(session).maxConcurrentRequests;
    for (let attempt = 0; ; attempt += 1) {
      try {
        // The slot is held while the request is out, never while waiting to retry.
        const response = await this.#requests.run(most, () => this.options.http.post<JmapResponse>(session.apiUrl, body));
        if (!Array.isArray(response?.methodResponses)) throw new EngineError({ code: 'invalid', message: 'Not a JMAP response.' });
        return response;
      } catch (error) {
        const failure = EngineError.from(error);
        if (failure.code !== 'rate_limited' || attempt >= maxRetries) throw failure;
        await (this.options.sleep ?? wait)(1000 * (failure.retryAfter ?? 2 ** attempt));
      }
    }
  }

  /** Upload a file as a blob; progress is reported when asked for. */
  async upload(accountId: string, blob: Blob, options: TransferOptions = {}): Promise<UploadResult> {
    const session = await this.session();
    const url = session.uploadUrl.replace('{accountId}', encodeURIComponent(accountId));
    const xhr = this.options.xhrUploads ?? typeof XMLHttpRequest !== 'undefined';
    return this.#uploads.run(coreLimits(session).maxConcurrentUpload, () => {
      if (options.onProgress && xhr) return xhrUpload(url, blob, this.options.http.xsrf(), options);
      return this.options.http.request<UploadResult>(url, {
        method: 'POST',
        body: blob,
        headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        timeoutMs: 0,
        signal: options.signal,
      });
    });
  }

  /** Download a blob. The gateway always serves it as an attachment. */
  async download(accountId: string, blobId: string, options: TransferOptions & { readonly name?: string; readonly type?: string } = {}): Promise<Blob> {
    const session = await this.session();
    const fill: Record<string, string> = {
      accountId,
      blobId,
      name: options.name ?? 'download',
      type: options.type ?? 'application/octet-stream',
    };
    const url = session.downloadUrl.replace(/\{(accountId|blobId|name|type)\}/g, (_, key: string) => encodeURIComponent(fill[key] ?? ''));
    return this.options.http.request<Blob>(url, { expect: 'blob', timeoutMs: 0, onProgress: options.onProgress, signal: options.signal });
  }
}
