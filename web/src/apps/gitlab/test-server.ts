// Tests only: a fake Aird for the GitLab page. It answers the page's
// /api/gitlab/* calls through a stand-in XMLHttpRequest (stub it with
// vi.stubGlobal('XMLHttpRequest', server.Xhr)) and the folder listing through
// a stand-in for getEngine().http. Its state (links, token, comments, issues)
// changes as the page writes, like the server's would.
import { EngineError } from '@engine';

type Raw = Record<string, unknown>;

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
}

/** An answer other than 200 JSON; a route may also throw it. */
export class Reply extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown = undefined,
    readonly options: { readonly text?: string; readonly type?: string; readonly fail?: 'offline' | 'timeout' } = {},
  ) {
    super(`HTTP ${status}`);
  }
}

/** An error as the server words it: {"error": "…", "code": "…"} (a code only where the server gives one). */
export const refuse = (status: number, error: string, code?: string) => new Reply(status, code ? { error, code } : { error });
/** Tornado's own error page, for an exception the handler didn't catch. */
export const crash = () => new Reply(500, undefined, { text: '<html><title>500: Internal Server Error</title></html>', type: 'text/html' });

export type FakeHandler = (request: FakeRequest) => unknown;

export interface FakeEntry {
  readonly name: string;
  readonly isDir?: boolean;
  readonly size?: number;
}

export const NO_TOKEN = 'Configure a GitLab token for this account';
/** The server's answers for a missing token and a folder with no link. */
const noToken = () => refuse(409, NO_TOKEN, 'gitlab_token_missing');
const noBinding = () => refuse(404, 'No GitLab binding for this folder', 'gitlab_no_binding');
/** The server refuses a JSON body over this (413). */
const MAX_JSON_BYTES = 512 * 1024;

export class FakeGitlab {
  readonly requests: FakeRequest[] = [];
  readonly folders = new Map<string, FakeEntry[]>();
  readonly bindings = new Map<string, Raw>();
  readonly comments = new Map<string, Raw[]>();
  /** Cached issues by the entry name they mention. */
  readonly issues = new Map<string, Raw[]>();
  /** Open issues the dashboard lists before #12 (newest first). */
  readonly newerIssues: Raw[] = [];
  tokenConfigured = true;
  readonly #routes: { method: string; pattern: RegExp; handler: FakeHandler }[] = [];
  readonly #failures: { match: (request: FakeRequest) => boolean; reply: Reply }[] = [];
  #nextComment = 100;
  #held: Promise<void> | null = null;
  readonly #failingFolders = new Set<string>();

  constructor() {
    this.#defaults();
  }

  /** Answer `method path` (a path under /api/gitlab/, '*' standing for one part); later routes win. */
  route(method: string, path: string, handler: FakeHandler): void {
    const pattern = new RegExp(`^/api/gitlab/${path.split('*').map(escapeRegex).join('[^/]+')}$`);
    this.#routes.unshift({ method, pattern, handler });
  }

  /** The next request to `method path` (or any) fails like this. */
  failNext(reply: Reply, method?: string, path?: string): void {
    this.#failures.push({ match: (request) => (!method || request.method === method) && (!path || request.path === `/api/gitlab/${path}`), reply });
  }

  /** Requests to `method /api/gitlab/<path>`. */
  calls(method: string, path: string): FakeRequest[] {
    return this.requests.filter((request) => request.method === method && request.path === `/api/gitlab/${path}`);
  }

  /** The link in effect for `path`: its own, or the nearest folder's above it. */
  bindingFor(path: string): Raw | null {
    let at = path;
    for (;;) {
      const found = this.bindings.get(at);
      if (found) return found;
      if (!at) return null;
      const slash = at.lastIndexOf('/');
      at = slash < 0 ? '' : at.slice(0, slash);
    }
  }

  link(folder: string, fields: Raw = {}): Raw {
    const binding = {
      owner_username: 'adam',
      folder_rel_path: folder,
      gitlab_host: 'https://gitlab.example.org',
      code_project: 'team/app',
      issues_project: 'team/app',
      board_iid: null,
      repo_path_prefix: '',
      updated_by: 'adam',
      updated_at: '2026-12-01T10:00:00Z',
      ...fields,
    };
    this.bindings.set(folder, binding);
    return binding;
  }

  comment(path: string, fields: Raw = {}): Raw {
    const comment = {
      id: `c${this.#nextComment++}`,
      owner_username: 'adam',
      file_rel_path: path,
      author_username: 'adam',
      body: 'A comment',
      created_at: '2026-12-09T10:00:00Z',
      edited_at: null,
      gitlab_issue_iid: null,
      gitlab_note_id: null,
      ...fields,
    };
    this.comments.set(path, [...(this.comments.get(path) ?? []), comment]);
    return comment;
  }

  /** Folder listings wait until the returned function is called. */
  holdFolders(): () => void {
    let release: () => void = () => undefined;
    this.#held = new Promise<void>((resolve) => {
      release = () => {
        this.#held = null;
        resolve();
      };
    });
    return release;
  }

  /** Listing `path` fails as a server error would (not as a missing folder). */
  failFolder(path: string): void {
    this.#failingFolders.add(path);
  }

  /** getEngine().http for the folder listing (GET /api/files/<folder>). */
  readonly http = {
    xsrf: () => 'test-xsrf',
    get: async (url: string): Promise<unknown> => {
      await Promise.resolve();
      const path = decodeURIComponent(new URL(url, 'http://aird.test').pathname.replace(/^\/api\/files\/?/, ''));
      this.requests.push({ method: 'GET', path: `/api/files/${path}`, query: new URLSearchParams(), body: undefined, headers: {} });
      if (this.#held) await this.#held;
      if (this.#failingFolders.has(path)) throw new EngineError({ code: 'internal', status: 500, message: 'Could not list folder' });
      const entries = this.folders.get(path);
      if (!entries) throw new EngineError({ code: 'not_found', status: 404, message: 'Directory not found' });
      return { path, files: entries.map((entry) => ({ name: entry.name, is_dir: entry.isDir === true, size_bytes: entry.size ?? 0 })) };
    },
  };

  /** XMLHttpRequest as the page uses it, answered by this server. */
  get Xhr(): typeof XMLHttpRequest {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the class below answers from this server
    const server = this;
    class FakeXhr {
      status = 0;
      responseText = '';
      responseURL = '';
      timeout = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      #method = 'GET';
      #url = '';
      #headers: Record<string, string> = {};
      #type = '';
      #done = false;

      open(method: string, url: string): void {
        this.#method = method;
        this.#url = url;
      }

      setRequestHeader(name: string, value: string): void {
        this.#headers[name] = value;
      }

      getResponseHeader(name: string): string | null {
        return name.toLowerCase() === 'content-type' ? this.#type : null;
      }

      abort(): void {
        if (this.#done) return;
        this.#done = true;
        this.onabort?.();
      }

      send(body: string | null): void {
        const target = new URL(this.#url, 'http://aird.test');
        const request: FakeRequest = {
          method: this.#method,
          path: target.pathname,
          query: target.searchParams,
          body: body === null ? undefined : (JSON.parse(body) as unknown),
          headers: { ...this.#headers },
        };
        server.requests.push(request);
        const tooLarge = body !== null && new TextEncoder().encode(body).length > MAX_JSON_BYTES;
        const answered = tooLarge ? Promise.resolve(refuse(413, 'JSON request body too large', 'too_large')) : server.answer(request);
        void answered.then((reply) => {
          if (this.#done) return;
          this.#done = true;
          if (reply.options.fail === 'offline') return this.onerror?.();
          if (reply.options.fail === 'timeout') return this.ontimeout?.();
          this.status = reply.status;
          this.#type = reply.options.type ?? 'application/json; charset=UTF-8';
          this.responseText = reply.options.text ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
          this.responseURL = target.href;
          this.onload?.();
        });
      }
    }
    return FakeXhr as unknown as typeof XMLHttpRequest;
  }

  async answer(request: FakeRequest): Promise<Reply> {
    await Promise.resolve();
    const failing = this.#failures.findIndex((failure) => failure.match(request));
    if (failing >= 0) {
      const [failure] = this.#failures.splice(failing, 1);
      if (failure) return failure.reply;
    }
    const route = this.#routes.find((item) => item.method === request.method && item.pattern.test(request.path));
    if (!route) return new Reply(404, undefined, { text: '<html><title>404: Not Found</title></html>', type: 'text/html' });
    try {
      const result = route.handler(request);
      return result instanceof Reply ? result : new Reply(200, result);
    } catch (error) {
      if (error instanceof Reply) return error;
      throw error;
    }
  }

  #needLinkAndToken(path: string): Raw {
    const binding = this.bindingFor(path);
    if (!binding) throw noBinding();
    if (!this.tokenConfigured) throw noToken();
    return binding;
  }

  #defaults(): void {
    const pathOf = (request: FakeRequest) => request.query.get('path') ?? '';
    const bodyOf = (request: FakeRequest): Raw => (typeof request.body === 'object' && request.body !== null ? (request.body as Raw) : {});
    this.route('GET', 'status', (request) => ({
      enabled: true,
      is_self: true,
      can_write: true,
      owner_username: 'adam',
      path: pathOf(request),
      binding: this.bindingFor(pathOf(request)),
      token_configured: this.tokenConfigured,
    }));
    this.route('PUT', 'bindings', (request) => {
      const body = bodyOf(request);
      if (!body['code_project']) return refuse(400, 'code_project is required');
      const binding = this.link(pathOf(request), { ...body, updated_at: new Date().toISOString() });
      return { binding };
    });
    this.route('DELETE', 'bindings', (request) => {
      this.bindings.delete(pathOf(request));
      return { ok: true };
    });
    this.route('PUT', 'token', (request) => {
      if (!bodyOf(request)['token']) return refuse(400, 'A GitLab token is required');
      this.tokenConfigured = true;
      return { ok: true, token_configured: true };
    });
    this.route('DELETE', 'token', () => {
      this.tokenConfigured = false;
      return { ok: true, token_configured: false };
    });
    this.route('GET', 'folder-meta', (request) => {
      const folder = pathOf(request);
      const counts: Record<string, number> = {};
      for (const name of request.query.getAll('name')) {
        const full = folder ? `${folder}/${name}` : name;
        counts[name] = [...this.comments.entries()].filter(([path]) => path === full || path.startsWith(`${full}/`)).reduce((sum, [, list]) => sum + list.length, 0);
      }
      return { binding: this.bindingFor(folder), comment_counts: counts, is_self: true, can_write: true };
    });
    this.route('GET', 'cached-issues', (request) => {
      if (!this.bindingFor(pathOf(request))) return noBinding();
      if (!this.tokenConfigured) return noToken();
      const byName: Record<string, Raw[]> = {};
      for (const name of request.query.getAll('name')) byName[name] = this.issues.get(name) ?? [];
      return { issues_by_name: byName, cache: { issue_count: 3, refreshed_at: '2026-12-10T08:00:00Z' } };
    });
    this.route('GET', 'pipelines', (request) => {
      this.#needLinkAndToken(pathOf(request));
      const latest = { id: 501, iid: 77, status: 'success', ref: 'main', web_url: 'https://gitlab.example.org/team/app/-/pipelines/501', updated_at: '2026-12-10T09:00:00Z' };
      return { pipelines: [latest], latest };
    });
    this.route('POST', 'refresh', (request) => {
      this.#needLinkAndToken(pathOf(request));
      return { ok: true, primary: { project_key: 'k', issue_count: 3, refreshed_at: new Date().toISOString() }, boards: [] };
    });
    this.route('GET', 'dashboard', (request) => {
      const binding = this.bindingFor(pathOf(request));
      if (!binding) return { binding: null, boards: [], gitlab_user: null, open_issues: [], merge_requests: [], active_users: [], cache: null };
      return {
        binding,
        boards: [],
        gitlab_user: { username: 'adam-gl', name: 'Adam' },
        open_issues: [
          ...this.newerIssues,
          { iid: 12, title: 'Login page is slow', web_url: 'https://gitlab.example.org/team/app/-/issues/12', state: 'opened', paths: ['README.md'], labels: [], assignees: [{ username: 'ben', name: 'Ben' }] },
        ],
        open_issue_count: 1 + this.newerIssues.length,
        merge_requests: [{ iid: 7, title: 'Speed up login', web_url: 'https://gitlab.example.org/team/app/-/merge_requests/7', detailed_merge_status: 'mergeable' }],
        open_mr_count: 1,
        active_users: [{ username: 'ben', name: 'Ben' }],
        cache: { issue_count: 1, refreshed_at: '2026-12-10T08:00:00Z' },
      };
    });
    const mr = {
      iid: 7,
      title: 'Speed up login',
      description: 'Caches the session lookup.',
      state: 'opened',
      web_url: 'https://gitlab.example.org/team/app/-/merge_requests/7',
      author: { username: 'ben', name: 'Ben' },
      source_branch: 'fast-login',
      target_branch: 'main',
      detailed_merge_status: 'mergeable',
      head_pipeline: { status: 'running' },
      updated_at: '2026-12-10T07:00:00Z',
    };
    this.route('GET', 'mrs', (request) => {
      this.#needLinkAndToken(pathOf(request));
      return { merge_requests: [mr, { ...mr, iid: 8, title: 'Draft: new board', draft: true, detailed_merge_status: 'draft_status' }] };
    });
    this.route('GET', 'mrs/*', (request) => {
      this.#needLinkAndToken(pathOf(request));
      return { merge_request: mr, notes: [{ id: 1, body: 'Looks good', author: { username: 'cleo', name: 'Cleo' }, created_at: '2026-12-10T08:00:00Z', system: false }, { id: 2, body: 'added 1 commit', system: true }] };
    });
    this.route('POST', 'mrs/*/notes', (request) => ({ note: { id: 3, body: bodyOf(request)['body'], author: { username: 'adam-gl', name: 'Adam' }, created_at: new Date().toISOString(), system: false } }));
    this.route('GET', 'board', (request) => {
      this.#needLinkAndToken(pathOf(request));
      return {
        board: { id: 3, name: 'Development' },
        lists: [{ id: 1, list_type: 'label', label: { name: 'Doing' }, position: 0 }],
        issues: [
          { iid: 12, title: 'Login page is slow', web_url: 'https://gitlab.example.org/team/app/-/issues/12', labels: ['Doing'], assignees: [{ username: 'ben', name: 'Ben' }], days_in_lane: 2.5, days_since_comment: 5 },
          { iid: 13, title: 'Write docs', web_url: 'https://gitlab.example.org/team/app/-/issues/13', labels: [], assignees: [], days_in_lane: 1, days_since_comment: 0.5 },
        ],
        busyness: { window_days: 10, hours_per_day: 8, capacity_hours: 80, users: [{ username: 'ben', allocated_hours: 24, free_hours: 56, capacity_hours: 80, load_ratio: 0.3 }] },
      };
    });
    this.route('GET', 'comments', (request) => ({ comments: this.comments.get(pathOf(request)) ?? [], can_write: true }));
    this.route('POST', 'comments', (request) => {
      const body = bodyOf(request);
      const text = typeof body['body'] === 'string' ? body['body'].trim() : '';
      if (!text) return refuse(400, 'Comment body is required');
      const comment = this.comment(pathOf(request), { body: text, gitlab_issue_iid: body['gitlab_issue_iid'] ?? null, created_at: new Date().toISOString() });
      return { comment };
    });
    const find = (request: FakeRequest): [string, Raw] => {
      const id = request.path.split('/')[4] ?? '';
      for (const [path, list] of this.comments) {
        const found = list.find((comment) => comment['id'] === id);
        if (found) return [path, found];
      }
      throw refuse(404, 'Comment not found');
    };
    const replace = (path: string, next: Raw) => {
      this.comments.set(
        path,
        (this.comments.get(path) ?? []).map((comment) => (comment['id'] === next['id'] ? next : comment)),
      );
      return next;
    };
    this.route('PATCH', 'comments/*', (request) => {
      const [path, comment] = find(request);
      return { comment: replace(path, { ...comment, body: bodyOf(request)['body'], edited_at: new Date().toISOString() }) };
    });
    this.route('DELETE', 'comments/*', (request) => {
      const [path, comment] = find(request);
      this.comments.set(
        path,
        (this.comments.get(path) ?? []).filter((item) => item !== comment),
      );
      return { ok: true };
    });
    this.route('POST', 'comments/*/promote', (request) => {
      const [path, comment] = find(request);
      if (!this.bindingFor(path)) return noBinding();
      if (!this.tokenConfigured) return noToken();
      const iid = bodyOf(request)['gitlab_issue_iid'];
      return { comment: replace(path, { ...comment, gitlab_issue_iid: iid, gitlab_note_id: 9001 }), note: { id: 9001 } };
    });
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
