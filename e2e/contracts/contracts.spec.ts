// Contract probes: the URLs and answers that clients outside the web app rely on.
//
// The old server-rendered pages give way to the new web app (web/, aird/next/) section by
// section, and then get deleted. The Android app, aird-cli (aird/cli/), the service worker
// and links people saved or were sent keep calling today's URLs, so each probe pins one of
// them against today's code: when one fails later, a client broke.
//
// - Request level only, and once: the desktop project runs them, the phone project skips.
// - Strict where a client parses the answer (fields, markers, bytes); loose where it only
//   needs the URL to answer: a page load gets HTML, the old page or the new web app, never
//   404/5xx, and lands where it should (not on a sign-in).
// - A page load is sent the way a browser sends one (Sec-Fetch-Dest: document) and the way
//   the service worker refetches one (Sec-Fetch-Dest: empty + X-Aird-Navigation: 1).
//   Clients that send neither (Android's native requests, aird-cli) are probed without.
// - Page loads the new web app may answer run with each of the person's switchable
//   sections old, then new; their own switches are put back afterwards.
// - Fixtures, made as ana and removed afterwards: a folder with one file, a share of it
//   with ben, a meeting and a poll. Seeded lists, chats and ana's calendar feed are read.
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { expect, test, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from '@playwright/test';
import { signInRequest, xsrfToken } from '../staging/auth';
import { kitInfo, stagingBaseURL, type Person } from '../staging/kit';

type Playwright = PlaywrightWorkerArgs['playwright'];
type HeaderMap = Record<string, string>;

const baseURL = stagingBaseURL();
const base = new URL(baseURL);
const tls = base.protocol === 'https:';

// Some probes switch sections and walk through both looks; the shared server can be slow.
test.describe.configure({ timeout: 90_000 });

// ------------------------------------------------------------------ how each client asks

const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
/** A browser's page load. */
const PAGE_LOAD: HeaderMap = {
  Accept: HTML_ACCEPT,
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
};
/** The service worker's refetch of a page load (aird/static/js/sw.js, pageInit). */
const SW_PAGE_LOAD: HeaderMap = {
  Accept: HTML_ACCEPT,
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'same-origin',
  'X-Aird-Navigation': '1',
};
const PAGE_LOADS: ReadonlyArray<readonly [string, HeaderMap]> = [
  ['page load', PAGE_LOAD],
  ['service worker page load', SW_PAGE_LOAD],
];
/** Android's AirdHttp get/call/json/form (airchat-android, com/aird/session/AirdHttp.kt). */
const ANDROID: HeaderMap = { Accept: 'application/json', 'Cache-Control': 'no-cache', Origin: base.origin };
/** Android's AirdHttp.saveTo, which opens and saves files. */
const ANDROID_SAVE: HeaderMap = { Accept: '*/*', 'Cache-Control': 'no-cache' };
/** aird-cli's requests.Session (aird/cli/session.py). */
const AIRD_CLI: HeaderMap = { 'User-Agent': 'aird-cli/0.1', Accept: '*/*' };
/** A browser fetching a service worker script. */
const WORKER_SCRIPT: HeaderMap = { Accept: '*/*', 'Service-Worker': 'script', 'Sec-Fetch-Dest': 'serviceworker' };

/** Android's Session.kt reads the signed-in name from /chat with this pattern. */
const CHAT_USER = /window\.__AIRD_CHAT_USER__\s*=\s*("(?:\\.|[^"])*")/;
/** aird-cli's refresh_xsrf reads the token from the login form with this pattern. */
const XSRF_FIELD = /name="_xsrf"\s+value="([^"]+)"/;

// ------------------------------------------------------------------ fixtures

const RUN = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
const DIR = `contract-probes-${RUN}`;
const FILE = 'probe notes.txt';
const FILE_PATH = `${DIR}/${FILE}`;
const TEXT = `Aird contract probe ${RUN}\n`;
const BYTES = Buffer.from(TEXT, 'utf8');

/** A fixture made in beforeAll; a probe that needs a missing one fails with why. */
type Made<T> = { ok: true; value: T } | { ok: false; why: string };

interface Fixtures {
  ana: APIRequestContext;
  ben: APIRequestContext;
  adam: APIRequestContext;
  /** DIR in ana's files. */
  dir: Made<string>;
  /** FILE_PATH, holding TEXT. */
  file: Made<string>;
  /** ana's share of FILE_PATH with ben (with a secret token, so guests need it). */
  share: Made<{ id: string; token: string }>;
  meet: Made<{ id: string; slug: string }>;
  poll: Made<string>;
  list: Made<{ id: string; item: string }>;
  conversation: Made<string>;
  /** ana's calendar feed token, and where Profile showed it. */
  feed: Made<{ token: string; from: string }>;
}

let fx: Fixtures;
const contexts: APIRequestContext[] = [];
const cleanup: Array<{ what: string; run: () => Promise<unknown> }> = [];

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function make<T>(what: string, run: () => Promise<T>): Promise<Made<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, why: `${what}: ${message(error)}` };
  }
}

function need<T>(made: Made<T>): T {
  if (!made.ok) throw new Error(`fixture missing: ${made.why}`);
  return made.value;
}

async function client(playwright: Playwright, url: string = baseURL): Promise<APIRequestContext> {
  const context = await playwright.request.newContext({ baseURL: url, ignoreHTTPSErrors: tls });
  contexts.push(context);
  return context;
}

async function signedIn(playwright: Playwright, who: Person): Promise<APIRequestContext> {
  const context = await client(playwright);
  await signInRequest(context, who);
  await context.get('/api/me'); // any Aird answer sets _xsrf
  await xsrfToken(context);
  return context;
}

/**
 * Signed in to the edge (the fake Authentik) but not yet to Aird: where Android is right
 * after its Authentik sign-in, and aird-cli with --token (a bearer token the outpost checks).
 */
async function edgeOnly(playwright: Playwright, who: Person): Promise<APIRequestContext> {
  const context = await client(playwright);
  const response = await context.get(`/__staging/login?user=${who}&rd=${encodeURIComponent('/__staging/health')}`);
  expect(response.ok(), `fake Authentik sign-in for ${who}`).toBe(true);
  expect(await cookie(context, '_xsrf'), 'no Aird answer yet').toBeUndefined();
  return context;
}

/**
 * Aird's own address past the edge, where its sign-in form still takes passwords (plain
 * HTTP on the kit's Aird port); undefined without kit info.
 */
function airdDirectURL(): string | undefined {
  let port: number;
  try {
    port = kitInfo().ports.aird;
  } catch {
    return undefined;
  }
  const url = new URL(baseURL);
  url.protocol = 'http:';
  url.port = String(port);
  return url.origin;
}

async function cookie(context: APIRequestContext, name: string): Promise<{ value: string; path: string } | undefined> {
  return (await context.storageState()).cookies.find((c) => c.name === name);
}

async function writeHeaders(context: APIRequestContext): Promise<HeaderMap> {
  return { Accept: 'application/json', 'X-XSRFToken': await xsrfToken(context) };
}

/** A path inside a URL the way the clients write it (Android's encodeRel, aird-cli's quote per segment). */
function rel(path: string): string {
  return path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

async function ok(pending: Promise<APIResponse>, what: string): Promise<APIResponse> {
  const response = await pending;
  if (!response.ok()) throw new Error(`${what}: HTTP ${response.status()} ${(await response.text()).slice(0, 300)}`);
  return response;
}

/** The answer's JSON, after checking its status (any 2xx unless `status` is given). */
async function jsonOf<T>(response: APIResponse, what: string, status?: number): Promise<T> {
  const text = await response.text();
  if (status === undefined) expect(response.ok(), `${what}: HTTP ${response.status()} ${text.slice(0, 300)}`).toBe(true);
  else expect(response.status(), `${what}: ${text.slice(0, 300)}`).toBe(status);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what}: not JSON: ${text.slice(0, 300)}`);
  }
}

/**
 * The edge's sign-in, where people without an Authentik session end up: the outpost's
 * /outpost.goauthentik.io/start, then Authentik's flow (/if/flow/…, /flows/…), on this
 * host (as on the kit) or Authentik's own. Not an Aird page.
 */
function onEdgeSignIn(landed: URL): boolean {
  return landed.host !== base.host || /^\/(?:outpost\.goauthentik\.io|if|flows)\//.test(landed.pathname);
}

/**
 * A page load answered with HTML (old page or the new web app), not an error and not the
 * edge's sign-in; landing on `path`, or anywhere in Aird when `path` is null.
 */
async function expectPage(response: APIResponse, path: string | null, what: string): Promise<string> {
  const body = await response.text();
  const landed = new URL(response.url());
  expect(response.status(), `${what}: status (landed on ${landed.pathname})`).toBe(200);
  expect(response.headers()['content-type'] ?? '', `${what}: content type`).toContain('text/html');
  if (path === null) expect(onEdgeSignIn(landed), `${what}: landed on the edge's sign-in, ${landed.pathname}`).toBe(false);
  else expect(landed.pathname, `${what}: where it landed`).toBe(path);
  return body;
}

interface Entry {
  name: string;
  is_dir: boolean;
  size_bytes: number;
  size_str: unknown;
  modified: unknown;
  tags: unknown;
  is_shared: unknown;
}

async function listing(context: APIRequestContext, dir: string, headers: HeaderMap): Promise<Entry[]> {
  const { files } = await jsonOf<{ files: Entry[] }>(await context.get(`/api/files/${rel(dir)}`, { headers }), `/api/files/${dir}`);
  return files;
}

/** Put a small text file in place through /upload, the way Android and aird-cli do. */
async function putText(context: APIRequestContext, dir: string, name: string, text: string): Promise<void> {
  const headers = {
    ...(await writeHeaders(context)),
    'X-Upload-Dir': encodeURIComponent(dir),
    'X-Upload-Filename': encodeURIComponent(name),
    'Content-Type': 'application/octet-stream',
  };
  await ok(context.post('/upload', { data: Buffer.from(text, 'utf8'), headers }), `upload ${name}`);
}

async function revoke(context: APIRequestContext, id: string): Promise<void> {
  await ok(context.post('/share/revoke', { form: { id }, headers: await writeHeaders(context) }), 'revoke a share');
}

// ------------------------------------------------------------------ the two looks

type Mode = 0 | 1;
const LOOKS: ReadonlyArray<{ name: string; mode: Mode }> = [
  { name: 'old look', mode: 0 },
  { name: 'new look', mode: 1 },
];

/**
 * Run `probe` with every switchable section old for `people`, then with every one new
 * (admin switches, as adam), and put their own switches back. Without the new web app
 * (next_shell off: /api/ui-next answers 404) it runs once, as things are.
 */
async function inEachLook(people: readonly Person[], probe: (look: string) => Promise<void>): Promise<void> {
  const admin = fx.adam;
  const state = await admin.get('/api/ui-next', { headers: { Accept: 'application/json' } });
  if (state.status() === 404) {
    await probe('old look (no new web app here)');
    return;
  }
  const { sections } = await jsonOf<{ sections: Array<{ id: string; maySwitch: boolean }> }>(state, 'GET /api/ui-next');
  const switchable = sections.filter((s) => s.maySwitch).map((s) => s.id);
  const saved = new Map<string, Mode | null>();
  for (const id of switchable) {
    const { people: chosen } = await jsonOf<{ people: Array<{ username: string; mode: Mode }> }>(
      await admin.get(`/api/ui-next/${id}/people`),
      `GET /api/ui-next/${id}/people`,
    );
    for (const who of people) saved.set(`${id}/${who}`, chosen.find((p) => p.username === who)?.mode ?? null);
  }
  const token = await xsrfToken(admin);
  const choose = async (mode: (id: string, who: Person) => Mode | null): Promise<void> => {
    for (const id of switchable) {
      for (const who of people) {
        await ok(
          admin.put(`/api/ui-next/${id}/people/${who}`, { data: { mode: mode(id, who) }, headers: { 'X-XSRFToken': token } }),
          `${id} switch for ${who}`,
        );
      }
    }
  };
  try {
    for (const look of LOOKS) {
      await choose(() => look.mode);
      await test.step(look.name, () => probe(look.name));
    }
  } finally {
    await choose((id, who) => saved.get(`${id}/${who}`) ?? null);
  }
}

/** `who` loads each [url, path it lands on] as a page (browser and service worker) in each look. */
async function pageLoadsInEachLook(
  context: APIRequestContext,
  who: Person,
  targets: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  await inEachLook([who], async (look) => {
    for (const [url, path] of targets) {
      for (const [kind, headers] of PAGE_LOADS) {
        await expectPage(await context.get(url, { headers }), path, `${who}, ${look}, ${kind} of ${url}`);
      }
    }
  });
}

// ------------------------------------------------------------------ aird-cli's bulk upload

const MiB = 1024 * 1024;
const BULK_STATUS = ['ok', 'generic error', 'ticket error', 'path error', 'size mismatch', 'quota exceeded', 'auth error'];
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Bytes from a socket, read as they are needed. */
class SocketReader {
  private buffer = Buffer.alloc(0);
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notify();
    });
    socket.on('error', (error: Error) => {
      this.failure = error;
      this.notify();
    });
    socket.on('close', () => {
      this.failure ??= new Error('the connection closed');
      this.notify();
    });
  }

  async take(count: number): Promise<Buffer> {
    while (this.buffer.length < count) await this.more();
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  /** The HTTP head of the answer, up to the blank line. */
  async head(): Promise<string> {
    let end = this.buffer.indexOf('\r\n\r\n');
    while (end < 0) {
      await this.more();
      end = this.buffer.indexOf('\r\n\r\n');
    }
    const head = this.buffer.subarray(0, end).toString('latin1');
    this.buffer = this.buffer.subarray(end + 4);
    return head;
  }

  private more(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

function xorMask(data: Buffer, mask: Buffer): Buffer {
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out.writeUInt8(data.readUInt8(i) ^ mask.readUInt8(i % 4), i);
  return out;
}

/** One masked client frame (RFC 6455), as aird-cli's _WsBinaryClient sends them. */
function frame(opcode: number, payload: Buffer): Buffer {
  let head: Buffer;
  if (payload.length < 126) {
    head = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    head = Buffer.from([0x80 | opcode, 0x80 | 126, 0, 0]);
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head.writeUInt8(0x80 | opcode, 0);
    head.writeUInt8(0x80 | 127, 1);
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const mask = randomBytes(4);
  return Buffer.concat([head, mask, xorMask(payload, mask)]);
}

async function readFrame(reader: SocketReader): Promise<{ opcode: number; payload: Buffer }> {
  const start = await reader.take(2);
  const opcode = start.readUInt8(0) & 0x0f;
  const second = start.readUInt8(1);
  let length = second & 0x7f;
  if (length === 126) length = (await reader.take(2)).readUInt16BE(0);
  else if (length === 127) length = Number((await reader.take(8)).readBigUInt64BE(0));
  const mask = second & 0x80 ? await reader.take(4) : undefined;
  const payload = await reader.take(length);
  return { opcode, payload: mask ? xorMask(payload, mask) : payload };
}

/**
 * aird-cli's bulk upload (aird/cli/bulk_transfer.py, bulk_put_file): a ticket from
 * /api/bulk/ticket, then /ws/bulk with all the session's cookies, an AIRD1 header frame
 * and the bytes in frames of at most 1 MiB. The server answers one status byte; this
 * returns its name ('ok' when the file landed), or how the session ended without one.
 */
async function bulkPut(context: APIRequestContext, dir: string, name: string, data: Buffer): Promise<string> {
  const minted = await context.post('/api/bulk/ticket', {
    data: { op: 'PUT', upload_dir: dir, filename: name, size: data.length },
    headers: { ...AIRD_CLI, 'Content-Type': 'application/json', 'X-XSRFToken': await xsrfToken(context) },
  });
  const ticket = await jsonOf<{ ticket: string; port: number; expires: number; ttl: number }>(minted, 'POST /api/bulk/ticket');
  expect(typeof ticket.ticket, 'bulk ticket: ticket').toBe('string');
  expect(typeof ticket.port, 'bulk ticket: port (0: no raw TCP port, use /ws/bulk)').toBe('number');
  expect(typeof ticket.expires, 'bulk ticket: expires').toBe('number');
  expect(typeof ticket.ttl, 'bulk ticket: ttl').toBe('number');
  const ticketBytes = Buffer.from(ticket.ticket, 'utf8');
  const ticketLength = Buffer.alloc(4);
  ticketLength.writeUInt32BE(ticketBytes.length);
  const header = Buffer.concat([Buffer.from('AIRD1', 'ascii'), Buffer.from([1]), ticketLength, ticketBytes]);

  const port = Number(base.port) || (tls ? 443 : 80);
  const socket = tls
    ? tlsConnect({ host: base.hostname, port, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] })
    : netConnect({ host: base.hostname, port });
  const reader = new SocketReader(socket);
  const timer = setTimeout(() => socket.destroy(new Error('/ws/bulk gave no status within 30 s')), 30_000);
  try {
    await once(socket, tls ? 'secureConnect' : 'connect');
    const key = randomBytes(16).toString('base64');
    const cookies = (await context.storageState()).cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    socket.write(
      [
        'GET /ws/bulk HTTP/1.1',
        `Host: ${base.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Origin: ${base.origin}`,
        `Cookie: ${cookies}`,
        '',
        '',
      ].join('\r\n'),
    );
    const head = await reader.head();
    expect(head.split('\r\n')[0], 'the /ws/bulk upgrade').toMatch(/^HTTP\/1\.1 101 /);
    // RFC 6455 fixes SHA-1 for this handshake value; aird-cli checks it the same way.
    // eslint-disable-next-line sonarjs/hashing
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    expect(head, 'Sec-WebSocket-Accept').toContain(accept);
    socket.write(frame(0x2, header));
    for (let at = 0; at < data.length; at += MiB) socket.write(frame(0x2, data.subarray(at, at + MiB)));
    return await bulkStatus(socket, reader);
  } finally {
    clearTimeout(timer);
    if (socket.writable) socket.end(frame(0x8, Buffer.alloc(0)));
    setTimeout(() => socket.destroy(), 5_000).unref();
  }
}

/** The status byte's name, answering pings on the way; or how the session ended without one. */
async function bulkStatus(socket: Socket, reader: SocketReader): Promise<string> {
  try {
    for (;;) {
      const { opcode, payload } = await readFrame(reader);
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
      } else if (opcode === 0x8) {
        return `closed without a status (${payload.subarray(2).toString('utf8')})`;
      } else if (opcode <= 0x2 && payload.length > 0) {
        const status = payload.readUInt8(0);
        return BULK_STATUS[status] ?? `status ${status}`;
      }
    }
  } catch (error) {
    return `ended without a status (${message(error)})`;
  }
}

// ------------------------------------------------------------------ setup

test.beforeAll(async ({ playwright }, testInfo) => {
  if (testInfo.project.name !== 'desktop') return;
  test.setTimeout(120_000);
  const ana = await signedIn(playwright, 'ana');
  const ben = await signedIn(playwright, 'ben');
  const adam = await signedIn(playwright, 'adam');

  const dir = await make(`a folder ${DIR} in ana's files`, async () => {
    await ok(ana.post('/mkdir', { form: { parent: '', name: DIR }, headers: await writeHeaders(ana) }), `mkdir ${DIR}`);
    cleanup.push({
      what: `delete ${DIR}`,
      run: async () => ok(ana.post('/delete', { form: { path: DIR, recursive: '1' }, headers: await writeHeaders(ana) }), `delete ${DIR}`),
    });
    return DIR;
  });

  const file = await make(`${FILE_PATH} holding a line of text`, async () => {
    need(dir);
    await putText(ana, DIR, FILE, TEXT);
    return FILE_PATH;
  });

  const share = await make('a share of it with ben', async () => {
    need(file);
    const created = await jsonOf<{ id: string; secret_token?: string }>(
      await ana.post('/share/create', { data: { paths: [FILE_PATH], allowed_users: ['ben'] }, headers: await writeHeaders(ana) }),
      'POST /share/create',
    );
    cleanup.push({ what: 'revoke the share', run: () => revoke(ana, created.id) });
    if (!created.secret_token) throw new Error('the share came without a secret token');
    return { id: created.id, token: created.secret_token };
  });

  const meet = await make('a meeting', async () => {
    const created = await jsonOf<{ id: string; slug: string }>(
      await ana.post('/api/meet', { data: { title: `Contract probe ${RUN}`, visibility: 'private' }, headers: await writeHeaders(ana) }),
      'POST /api/meet',
    );
    cleanup.push({
      what: 'remove the meeting',
      run: async () => ok(ana.delete(`/api/meet/${created.id}/remove`, { headers: await writeHeaders(ana) }), 'remove the meeting'),
    });
    return { id: created.id, slug: created.slug };
  });

  const poll = await make('a poll', async () => {
    const created = await jsonOf<{ id: string }>(
      await ana.post('/api/polls', {
        data: { question: `Contract probe ${RUN}?`, options: ['Yes', 'No'], visibility: 'private' },
        headers: await writeHeaders(ana),
      }),
      'POST /api/polls',
    );
    cleanup.push({
      what: 'delete the poll',
      run: async () => ok(ana.delete(`/api/polls/${created.id}`, { headers: await writeHeaders(ana) }), 'delete the poll'),
    });
    return created.id;
  });

  const list = await make("one of ana's seeded lists with an item", async () => {
    const { lists } = await jsonOf<{ lists: Array<{ id: string; organizer: string }> }>(await ana.get('/api/lists'), 'GET /api/lists');
    for (const candidate of lists.filter((l) => l.organizer === 'ana')) {
      const { items } = await jsonOf<{ items: Array<{ id: string }> }>(
        await ana.get(`/api/lists/${candidate.id}`),
        `GET /api/lists/${candidate.id}`,
      );
      const item = items[0];
      if (item) return { id: candidate.id, item: item.id };
    }
    throw new Error('ana has no list with items; is the kit seeded?');
  });

  const conversation = await make("one of ana's seeded chats", async () => {
    const { conversations } = await jsonOf<{ conversations: Array<{ id: string; kind: string }> }>(
      await ana.get('/api/chat/conversations'),
      'GET /api/chat/conversations',
    );
    const chat = conversations.find((c) => c.kind === 'dm') ?? conversations[0];
    if (!chat) throw new Error('ana has no chats; is the kit seeded?');
    return chat.id;
  });

  // Profile shows the feed link: the new one in GET /api/account/mail (feedUrl, the full
  // https URL), the old one in the /profile page until that page is deleted. Both show
  // the same token (store.ensure_feed_token()); the probe below names the one it used.
  const feed = await make("ana's calendar feed token, from Profile", async () => {
    const FEED_LINK = /\/calendar\/feed\/([\w-]+)\.ics/;
    const reply = await ana.get('/api/account/mail', { headers: { Accept: 'application/json' } });
    let feedUrl = '';
    if (reply.ok()) {
      try {
        const { feedUrl: url } = JSON.parse(await reply.text()) as { feedUrl?: unknown };
        if (typeof url === 'string') feedUrl = url;
      } catch {
        // Not the new Profile's reply: the old page has the link.
      }
    }
    const fromJson = FEED_LINK.exec(feedUrl)?.[1];
    if (fromJson) return { token: fromJson, from: 'GET /api/account/mail (feedUrl)' };
    const page = await ana.get('/profile');
    const fromPage = FEED_LINK.exec(await page.text())?.[1];
    if (!fromPage) throw new Error(`no feed link: /api/account/mail HTTP ${reply.status()}, /profile HTTP ${page.status()}`);
    return { token: fromPage, from: 'the old /profile page' };
  });

  fx = { ana, ben, adam, dir, file, share, meet, poll, list, conversation, feed };
});

test.afterAll(async ({}, testInfo) => {
  if (testInfo.project.name !== 'desktop') return;
  const failed: string[] = [];
  for (const step of cleanup.splice(0).reverse()) {
    try {
      await step.run();
    } catch (error) {
      failed.push(`${step.what}: ${message(error)}`);
    }
  }
  for (const context of contexts.splice(0)) await context.dispose();
  if (failed.length > 0) throw new Error(`cleanup: ${failed.join('; ')}`);
});

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'request-level probes: the desktop project runs them once');
});

// ------------------------------------------------------------------ Android

test('android: /login?next=/chat signs in and lands on /chat HTML with an _xsrf cookie (native request and WebView page load)', async ({
  playwright,
}) => {
  await inEachLook(['ana'], async (look) => {
    // Session.probe: AirdHttp.get follows the redirects; later writes read _xsrf from the cookie jar.
    for (const [kind, headers] of [['native request', ANDROID], ['WebView page load', PAGE_LOAD]] as const) {
      const phone = await edgeOnly(playwright, 'ana');
      await expectPage(await phone.get('/login?next=%2Fchat', { headers }), '/chat', `${look}, ${kind}`);
      const xsrf = await cookie(phone, '_xsrf');
      expect(xsrf?.value, `${look}, ${kind}: _xsrf cookie`).toBeTruthy();
      expect(xsrf?.path, `${look}, ${kind}: _xsrf cookie path`).toBe('/');
    }
  });
});

test('android: /chat answers HTML with __AIRD_CHAT_USER__ for Accept: application/json', async () => {
  await inEachLook(['ana'], async (look) => {
    const html = await expectPage(await fx.ana.get('/chat', { headers: ANDROID }), '/chat', `${look}: /chat`);
    const quoted = CHAT_USER.exec(html)?.[1];
    expect(quoted, `${look}: Session.kt's pattern finds window.__AIRD_CHAT_USER__`).toBeTruthy();
    const user: unknown = JSON.parse(quoted ?? '""');
    expect(user, `${look}: the signed-in name`).toBe('ana');
  });
});

test('android: /api/chat/conversations items carry _me', async () => {
  const { conversations } = await jsonOf<{ conversations: Array<{ _me?: unknown }> }>(
    await fx.ana.get('/api/chat/conversations', { headers: ANDROID }),
    'GET /api/chat/conversations',
    200,
  );
  expect(conversations.length, 'ana has seeded chats').toBeGreaterThan(0);
  for (const conversation of conversations) expect(conversation._me).toBe('ana');
});

test('android: /api/users/search?q= answers users[].username', async () => {
  const { users } = await jsonOf<{ users: Array<{ username?: unknown }> }>(
    await fx.ana.get(`/api/users/search?q=${encodeURIComponent('be')}`, { headers: ANDROID }),
    'GET /api/users/search',
    200,
  );
  expect(users.map((u) => u.username)).toContain('ben');
});

test('android: /api/features answers an object of boolean flags', async () => {
  const features = await jsonOf<Record<string, unknown>>(await fx.ana.get('/api/features', { headers: ANDROID }), 'GET /api/features', 200);
  for (const flag of ['file_upload', 'file_delete', 'file_share', 'folder_create', 'direct_messages']) {
    expect(typeof features[flag], `${flag} (FilesRepository.features reads every key with optBoolean)`).toBe('boolean');
  }
  for (const [flag, value] of Object.entries(features)) expect(typeof value, flag).toBe('boolean');
});

test('android: /api/runtime-config answers directUploadMaxBytes and maxFileSize', async () => {
  const config = await jsonOf<{ directUploadMaxBytes?: unknown; maxFileSize?: unknown }>(
    await fx.ana.get('/api/runtime-config', { headers: ANDROID }),
    'GET /api/runtime-config',
    200,
  );
  expect(Number.isInteger(config.directUploadMaxBytes), 'directUploadMaxBytes').toBe(true);
  expect(Number.isInteger(config.maxFileSize), 'maxFileSize').toBe(true);
  expect(Number(config.directUploadMaxBytes)).toBeGreaterThan(0);
  expect(Number(config.maxFileSize)).toBeGreaterThanOrEqual(Number(config.directUploadMaxBytes));
});

test('android: /api/files/<path> lists entries with the fields FilesRepository.list reads', async () => {
  need(fx.file);
  const response = await fx.ana.get(`/api/files/${rel(DIR)}`, { headers: ANDROID });
  const body = await jsonOf<{ files: Entry[]; tag_colors?: unknown; can_tag?: unknown }>(response, `GET /api/files/${DIR}`, 200);
  expect(typeof body.tag_colors, 'tag_colors').toBe('object');
  expect(typeof body.can_tag, 'can_tag').toBe('boolean');
  const entry = body.files.find((f) => f.name === FILE);
  expect(entry, `${FILE} is listed`).toBeTruthy();
  expect(entry?.is_dir).toBe(false);
  expect(entry?.size_bytes).toBe(BYTES.length);
  expect(typeof entry?.size_str, 'size_str').toBe('string');
  expect(typeof entry?.modified, 'modified').toBe('string');
  expect(Array.isArray(entry?.tags), 'tags').toBe(true);
  expect(typeof entry?.is_shared, 'is_shared').toBe('boolean');
});

test('android: /files/<path>?download=1 answers the bytes (saveTo, and as a page load in each look)', async () => {
  need(fx.file);
  const url = `/files/${rel(FILE_PATH)}?download=1`;
  const saved = await fx.ana.get(url, { headers: ANDROID_SAVE });
  expect(saved.status(), 'saveTo').toBe(200);
  expect(saved.headers()['content-type'] ?? '', 'saveTo opens the file by its Content-Type').toContain('text/plain');
  expect(await saved.text()).toBe(TEXT);
  // DownloadManager and a tapped link: never a page in front of the file.
  await inEachLook(['ana'], async (look) => {
    for (const [kind, headers] of PAGE_LOADS) {
      const response = await fx.ana.get(url, { headers });
      expect(response.status(), `${look}, ${kind}`).toBe(200);
      expect(await response.text(), `${look}, ${kind}`).toBe(TEXT);
    }
  });
});

test('android: /upload takes X-Upload-Dir and X-Upload-Filename (an empty file)', async () => {
  need(fx.dir);
  const name = `android empty ${RUN}.txt`;
  const response = await fx.ana.post('/upload', {
    data: Buffer.alloc(0),
    headers: {
      ...ANDROID,
      'X-XSRFToken': await xsrfToken(fx.ana),
      'X-Upload-Dir': encodeURIComponent(DIR),
      'X-Upload-Filename': encodeURIComponent(name),
      'Content-Type': 'application/octet-stream',
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  expect((await listing(fx.ana, DIR, ANDROID)).find((f) => f.name === name)?.size_bytes).toBe(0);
});

test('android: /upload stores a non-empty file', async () => {
  need(fx.dir);
  const name = `android ${RUN}.txt`;
  const response = await fx.ana.post('/upload', {
    data: BYTES,
    headers: {
      ...ANDROID,
      'X-XSRFToken': await xsrfToken(fx.ana),
      'X-Upload-Dir': encodeURIComponent(DIR),
      'X-Upload-Filename': encodeURIComponent(name),
      'Content-Type': 'application/octet-stream',
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  expect((await listing(fx.ana, DIR, ANDROID)).find((f) => f.name === name)?.size_bytes).toBe(BYTES.length);
});

test('android: /api/upload/range/* takes a session, a chunk and a status check (the upload fallback)', async () => {
  need(fx.dir);
  const { directUploadMaxBytes } = await jsonOf<{ directUploadMaxBytes: number }>(
    await fx.ana.get('/api/runtime-config', { headers: ANDROID }),
    'GET /api/runtime-config',
  );
  // FileUploader goes ranged from directUploadMaxBytes up; the server must take that size.
  // Completing one takes that many bytes (100 MiB on the kit), so the probe stops at the
  // status check and discards the upload; pytest covers the finish.
  const size = directUploadMaxBytes;
  const write = { ...ANDROID, 'X-XSRFToken': await xsrfToken(fx.ana) };
  const session = await jsonOf<{ upload_id?: unknown }>(
    await fx.ana.post('/api/upload/range/session', { data: { upload_dir: DIR, filename: `ranged ${RUN}.zip`, total_size: size }, headers: write }),
    'POST /api/upload/range/session',
  );
  expect(typeof session.upload_id, 'upload_id').toBe('string');
  const id = String(session.upload_id);
  try {
    const chunk = randomBytes(16);
    const put = await fx.ana.put(`/api/upload/range/${encodeURIComponent(id)}`, {
      data: chunk,
      headers: { ...write, 'Content-Range': `bytes 0-15/${size}`, 'Content-Type': 'application/octet-stream' },
    });
    expect(put.status(), `PUT a chunk: ${await put.text()}`).toBe(200);
    const status = await jsonOf<{ complete?: unknown; ranges?: unknown }>(
      await fx.ana.get(`/api/upload/range/${encodeURIComponent(id)}/status`, { headers: ANDROID }),
      'GET /api/upload/range/<id>/status',
      200,
    );
    expect(status.complete, 'complete').toBe(false);
    expect(status.ranges, 'ranges: inclusive [start, end] pairs').toEqual([[0, 15]]);
  } finally {
    await ok(fx.ana.delete(`/api/upload/range/${encodeURIComponent(id)}`, { headers: write }), 'discard the upload');
  }
});

test('android: /mkdir and /delete take form fields', async () => {
  need(fx.dir);
  const write = { ...ANDROID, 'X-XSRFToken': await xsrfToken(fx.ana) };
  const name = 'android folder';
  const made = await fx.ana.post('/mkdir', { form: { parent: DIR, name }, headers: write });
  expect(made.ok(), `mkdir: HTTP ${made.status()} ${await made.text()}`).toBe(true);
  expect((await listing(fx.ana, DIR, ANDROID)).find((f) => f.name === name)?.is_dir, 'the folder is there').toBe(true);
  const gone = await fx.ana.post('/delete', { form: { path: `${DIR}/${name}`, recursive: '1' }, headers: write });
  expect(gone.ok(), `delete: HTTP ${gone.status()} ${await gone.text()}`).toBe(true);
  expect((await listing(fx.ana, DIR, ANDROID)).find((f) => f.name === name), 'the folder is gone').toBeUndefined();
});

test('android: /share/create answers the link in url, and a guest can open it', async ({ playwright }) => {
  need(fx.file);
  const created = await jsonOf<{ id?: unknown; url?: unknown }>(
    await fx.ana.post('/share/create', {
      data: { paths: [FILE_PATH], share_type: 'static', disable_token: true },
      headers: { ...ANDROID, 'X-XSRFToken': await xsrfToken(fx.ana) },
    }),
    'POST /share/create',
  );
  expect(typeof created.id, 'id').toBe('string');
  expect(typeof created.url, 'url').toBe('string');
  try {
    // FilesRepository.share makes a relative url absolute with the server's address.
    const link = new URL(String(created.url), baseURL);
    expect(link.pathname).toMatch(/^\/shared\/[^/]+$/);
    const guest = await client(playwright);
    for (const [kind, headers] of PAGE_LOADS) {
      await expectPage(await guest.get(link.pathname, { headers }), link.pathname, `guest ${kind} of the link`);
    }
  } finally {
    await revoke(fx.ana, String(created.id));
  }
});

test('android: POST and DELETE /admin/api/abac/tags tag and untag a path (adam, the admin)', async () => {
  const tag = `contract-probe-${RUN}`;
  const glob = `/${FILE_PATH}`;
  const write = { ...ANDROID, 'X-XSRFToken': await xsrfToken(fx.adam) };
  cleanup.push({
    what: `drop the tag ${tag}`,
    run: async () => ok(fx.adam.delete('/admin/api/abac/tags', { data: { tag }, headers: { ...ANDROID, 'X-XSRFToken': await xsrfToken(fx.adam) } }), 'drop the tag'),
  });
  const added = await fx.adam.post('/admin/api/abac/tags', { data: { tag, glob_pattern: glob, auto_color: true }, headers: write });
  expect(added.status(), `tag: ${await added.text()}`).toBe(201);
  const removed = await jsonOf<{ deleted?: unknown; count?: unknown }>(
    await fx.adam.delete('/admin/api/abac/tags', { data: { tag, glob_pattern: glob }, headers: write }),
    'untag',
    200,
  );
  expect(removed).toMatchObject({ deleted: true, count: 1 });
});

// ------------------------------------------------------------------ aird-cli

test('aird-cli: /login hands out _xsrf (a cookie through the edge, the name="_xsrf" field on the form)', async ({ playwright }) => {
  // Through the edge as aird-cli --token is: refresh_xsrf, then check_auth.
  const cli = await edgeOnly(playwright, 'ana');
  const login = await cli.get('/login', { headers: AIRD_CLI });
  expect(login.ok(), `GET /login: HTTP ${login.status()}`).toBe(true);
  expect((await cookie(cli, '_xsrf'))?.value, '_xsrf cookie').toBeTruthy();
  const { files } = await jsonOf<{ files?: unknown }>(await cli.get('/api/files/', { headers: AIRD_CLI }), 'check_auth: GET /api/files/', 200);
  expect(Array.isArray(files), 'files').toBe(true);

  // The form itself: the edge allows Authentik only and sends people without a session to
  // its sign-in, so Aird's form is read on Aird's own port, the way a LAN install serves it.
  const directURL = airdDirectURL();
  if (directURL === undefined) {
    test.skip(true, 'no staging kit info: cannot reach Aird past the edge');
    return;
  }
  const direct = await client(playwright, directURL);
  const form = await direct.get('/login', { headers: AIRD_CLI });
  expect(form.status()).toBe(200);
  expect(XSRF_FIELD.exec(await form.text())?.[1], 'aird-cli finds the token in the form').toBeTruthy();
});

test('aird-cli: POST /login takes the form with _xsrf (a sign-in 302/303 is not provable on staging)', async ({ playwright }) => {
  // aird-cli login posts username, password and _xsrf (field and X-XSRFToken) without
  // following redirects and wants 302/303. Staging cannot show that answer: through the
  // edge Aird allows Authentik only (403) and the edge sends people without a session to
  // its sign-in; on Aird's own port the seeded people's passwords are in a private file
  // and making a throwaway person needs the old admin pages and a mailbox. So this posts
  // the form for nobody and checks Aird's form handler took it (XSRF passed: not 403).
  const directURL = airdDirectURL();
  if (directURL === undefined) {
    test.skip(true, 'no staging kit info: cannot reach Aird past the edge');
    return;
  }
  const direct = await client(playwright, directURL);
  const xsrf = XSRF_FIELD.exec(await (await direct.get('/login', { headers: AIRD_CLI })).text())?.[1] ?? '';
  expect(xsrf, 'the form carries _xsrf').toBeTruthy();
  const response = await direct.post('/login', {
    form: { username: `nobody-${RUN}`, password: randomBytes(12).toString('base64url'), _xsrf: xsrf },
    headers: { ...AIRD_CLI, 'X-XSRFToken': xsrf },
    maxRedirects: 0,
  });
  // 200: the form again, wrong name or password; 429: the per-address limit (5 in 5 minutes).
  expect([200, 429], `POST /login: HTTP ${response.status()}`).toContain(response.status());
  expect(XSRF_FIELD.test(await response.text()), 'the login form answers').toBe(true);
});

test('aird-cli: /api/files/ lists folders (a file answers 404) and /files/<path>?download=1 answers HEAD, GET and Range', async () => {
  need(fx.file);
  const root = await jsonOf<{ files: Entry[] }>(await fx.ana.get('/api/files/', { headers: AIRD_CLI }), 'GET /api/files/', 200);
  expect(root.files.find((f) => f.name === DIR)?.is_dir, `${DIR} in the root listing`).toBe(true);
  const entry = (await listing(fx.ana, DIR, AIRD_CLI)).find((f) => f.name === FILE);
  expect(entry?.is_dir).toBe(false);
  expect(entry?.size_bytes, 'iter_tree reads size_bytes').toBe(BYTES.length);
  // expand_paths_to_files: a 404 from /api/files/<path> means the path is a file.
  expect((await fx.ana.get(`/api/files/${rel(FILE_PATH)}`, { headers: AIRD_CLI })).status()).toBe(404);

  const url = `/files/${rel(FILE_PATH)}?download=1`;
  const head = await fx.ana.head(url, { headers: AIRD_CLI });
  expect(head.status(), 'HEAD').toBe(200);
  expect(head.headers()['content-length'], 'HEAD Content-Length').toBe(String(BYTES.length));
  const whole = await fx.ana.get(url, { headers: AIRD_CLI });
  expect(whole.status()).toBe(200);
  expect(await whole.text()).toBe(TEXT);
  // download_file_ranged writes each answer at its range's offset.
  const part = await fx.ana.get(url, { headers: { ...AIRD_CLI, Range: 'bytes=2-9' } });
  expect(part.status(), 'Range GET').toBe(206);
  expect((await part.body()).equals(BYTES.subarray(2, 10)), 'the requested bytes').toBe(true);
});

test('aird-cli: /upload?upload_dir=&upload_filename= takes an empty file', async () => {
  need(fx.dir);
  const name = `cli empty ${RUN}.txt`;
  const query = new URLSearchParams({ upload_dir: DIR, upload_filename: name }).toString();
  const response = await fx.ana.post(`/upload?${query}`, {
    data: Buffer.alloc(0),
    headers: { ...AIRD_CLI, 'X-XSRFToken': await xsrfToken(fx.ana), 'Content-Type': 'application/octet-stream' },
  });
  expect(response.status(), await response.text()).toBe(200);
  expect((await listing(fx.ana, DIR, AIRD_CLI)).find((f) => f.name === name)?.size_bytes).toBe(0);
});

test('aird-cli: /upload?upload_dir=&upload_filename= stores a non-empty file', async () => {
  need(fx.dir);
  const name = `cli ${RUN}.txt`;
  const query = new URLSearchParams({ upload_dir: DIR, upload_filename: name }).toString();
  const response = await fx.ana.post(`/upload?${query}`, {
    data: BYTES,
    headers: { ...AIRD_CLI, 'X-XSRFToken': await xsrfToken(fx.ana), 'Content-Type': 'application/octet-stream' },
  });
  expect(response.status(), await response.text()).toBe(200);
  expect((await listing(fx.ana, DIR, AIRD_CLI)).find((f) => f.name === name)?.size_bytes).toBe(BYTES.length);
});

test('aird-cli: /share/list shows a share to its owner (shares[id].paths) and to ben (shared_with_me)', async () => {
  const share = need(fx.share);
  const mine = await jsonOf<{ shares?: Record<string, { paths?: unknown }> }>(
    await fx.ana.get('/share/list', { headers: AIRD_CLI }),
    "ana's /share/list",
    200,
  );
  expect(mine.shares?.[share.id]?.paths, 'shares[id].paths').toEqual([FILE_PATH]);
  const theirs = await jsonOf<{ shared_with_me?: Array<{ id?: unknown; paths?: unknown }> }>(
    await fx.ben.get('/share/list', { headers: AIRD_CLI }),
    "ben's /share/list",
    200,
  );
  expect(theirs.shared_with_me?.find((s) => s.id === share.id), 'shared_with_me[].id').toBeTruthy();
});

/** Aird takes 10 share-token checks per 5 minutes per address (and worker); quick re-runs can hit that. */
function tokenLimitNote(response: APIResponse): string {
  return response.status() === 429 ? ' (the share-token limit: run again in 5 minutes)' : '';
}

/** aird-cli's share_file_paths: the JSON list in <script id="files-json">. */
function filesJson(html: string): unknown {
  const start = html.indexOf('id="files-json"');
  const gt = start < 0 ? -1 : html.indexOf('>', start);
  const end = gt < 0 ? -1 : html.indexOf('</script>', gt);
  if (end < 0) return null;
  return JSON.parse(html.slice(gt + 1, end).trim()) as unknown;
}

test('aird-cli: /shared/<sid>/verify takes the token, /shared/<sid> carries files-json, /shared/<sid>/file/* downloads (ben)', async () => {
  const share = need(fx.share);
  // verify_share: refresh_xsrf (GET /login), then the token as JSON with X-XSRFToken.
  await fx.ben.get('/login', { headers: AIRD_CLI });
  const verified = await fx.ben.post(`/shared/${share.id}/verify`, {
    data: { token: share.token },
    headers: { ...AIRD_CLI, 'X-XSRFToken': await xsrfToken(fx.ben) },
  });
  expect(verified.status(), `verify: ${await verified.text()}${tokenLimitNote(verified)}`).toBe(200);
  const page = await fx.ben.get(`/shared/${share.id}`, { headers: AIRD_CLI });
  expect(page.status(), 'GET /shared/<sid>').toBe(200);
  expect(filesJson(await page.text()), 'the files-json list').toContain(FILE_PATH);
  const file = await fx.ben.get(`/shared/${share.id}/file/${rel(FILE_PATH)}?download=1`, { headers: AIRD_CLI });
  expect(file.status(), 'download_share_file').toBe(200);
  expect(await file.text()).toBe(TEXT);
});

test('aird-cli: /api/bulk/ticket mints a ticket and /ws/bulk takes it (the upload, where the server runs bulk transfers)', async () => {
  test.skip(tls, 'aird-cli refuses the bulk WebSocket over TLS (aird/cli/bulk_transfer.py)');
  need(fx.dir);
  // Aird starts its bulk engine only with the wireguard transfer profile or AIRD_BULK_PORT
  // (aird/main.py, _maybe_start_bulk_server), and then in worker 0 only. Elsewhere /ws/bulk
  // still takes the upgrade, then answers 503 "Bulk transfer not enabled" and hangs up.
  const config = await jsonOf<{ profile?: unknown; bulkTcpPort?: unknown }>(
    await fx.ana.get('/api/runtime-config', { headers: AIRD_CLI }),
    'GET /api/runtime-config',
    200,
  );
  const bulkOn = config.profile === 'wireguard' || Number(config.bulkTcpPort) > 0;
  const name = `bulk ${RUN}.zip`;
  // Two data frames when it counts, like the first chunk of a bigger file.
  const data = randomBytes(bulkOn ? MiB + 100 * 1024 : 16);
  const status = await bulkPut(fx.ana, DIR, name, data);
  if (bulkOn) expect(status, 'the status byte').toBe('ok');
  else {
    test.info().annotations.push({
      type: 'not exercised',
      description: `transfer profile ${String(config.profile)}: no bulk engine here, so the upload ${status}`,
    });
  }
  if (status !== 'ok') return;
  const path = `${DIR}/${name}`;
  const back = await fx.ana.get(`/files/${rel(path)}?download=1`, { headers: AIRD_CLI });
  expect(back.status()).toBe(200);
  expect((await back.body()).equals(data), 'the same bytes come back').toBe(true);
});

// ------------------------------------------------------------------ service worker and PWA

test('service worker: /sw.js (signed in or out) and /sw-transfer.js (older registrations) answer the worker script', async ({ playwright }) => {
  const guest = await client(playwright);
  const checks: ReadonlyArray<readonly [string, APIRequestContext, string]> = [
    ['signed out', guest, '/sw.js'],
    ['ana', fx.ana, '/sw.js'],
    // Not open at the edge: a signed-out browser's update check gets the sign-in redirect.
    ['ana', fx.ana, '/sw-transfer.js'],
  ];
  for (const [who, context, path] of checks) {
    const response = await context.get(path, { headers: WORKER_SCRIPT, maxRedirects: 0 });
    expect(response.status(), `${who}: ${path}`).toBe(200);
    expect(response.headers()['content-type'] ?? '', `${who}: ${path} content type`).toMatch(/javascript/);
    expect(response.headers()['service-worker-allowed'], `${who}: ${path} Service-Worker-Allowed`).toBe('/');
  }
});

test('service worker: /static/pwa-shell.html answers the offline shell page', async ({ playwright }) => {
  const guest = await client(playwright);
  // install caches it with a plain fetch; the installed app opens it as a page.
  const cached = await guest.get('/static/pwa-shell.html', { maxRedirects: 0 });
  expect(cached.status(), 'signed out').toBe(200);
  expect(cached.headers()['content-type'] ?? '').toContain('text/html');
  for (const [kind, headers] of PAGE_LOADS) {
    await expectPage(await fx.ana.get('/static/pwa-shell.html', { headers }), '/static/pwa-shell.html', `ana, ${kind}`);
  }
});

test('service worker: /api/static-manifest answers {build, files}', async () => {
  const manifest = await jsonOf<{ build?: unknown; files?: unknown }>(await fx.ana.get('/api/static-manifest'), 'GET /api/static-manifest', 200);
  expect(typeof manifest.build, 'build').toBe('string');
  expect(String(manifest.build), 'build').not.toBe('');
  expect(manifest.files !== null && typeof manifest.files === 'object', 'files is an object').toBe(true);
});

test('pwa: /manifest.webmanifest answers the manifest; its icons, start_url and shortcuts answer', async ({ playwright }) => {
  const guest = await client(playwright);
  const response = await guest.get('/manifest.webmanifest', { maxRedirects: 0 });
  expect(response.headers()['content-type'] ?? '', 'content type').toContain('application/manifest+json');
  const manifest = await jsonOf<{
    start_url?: string;
    scope?: unknown;
    icons?: Array<{ src: string }>;
    shortcuts?: Array<{ url: string; icons?: Array<{ src: string }> }>;
  }>(response, 'GET /manifest.webmanifest', 200);
  expect(typeof manifest.start_url, 'start_url').toBe('string');
  expect(manifest.icons?.length, 'icons').toBeGreaterThan(0);
  const icons = new Set([
    ...(manifest.icons ?? []).map((icon) => icon.src),
    ...(manifest.shortcuts ?? []).flatMap((shortcut) => (shortcut.icons ?? []).map((icon) => icon.src)),
    '/static/img/apple-touch-icon.png', // _pwa_head.html
  ]);
  for (const src of icons) {
    const icon = await guest.get(src, { maxRedirects: 0 });
    expect(icon.status(), src).toBe(200);
    expect(icon.headers()['content-type'] ?? '', src).toMatch(/^image\//);
  }
  // The installed app opens start_url and its shortcuts as pages.
  const pages = [manifest.start_url ?? '', ...(manifest.shortcuts ?? []).map((shortcut) => shortcut.url)];
  await pageLoadsInEachLook(fx.ana, 'ana', pages.map((url) => [url, new URL(url, baseURL).pathname] as const));
});

// ------------------------------------------------------------------ links

test('link: /shared/<sid>, /shared/<sid>/verify and /shared/<sid>/file/* for a guest with the token', async ({ playwright }) => {
  const share = need(fx.share);
  const guest = await client(playwright);
  const shared = `/shared/${share.id}`;
  for (const [kind, headers] of PAGE_LOADS) {
    await expectPage(await guest.get(shared, { headers }), `${shared}/verify`, `${kind} of /shared/<sid> (asks for the token)`);
    await expectPage(await guest.get(`${shared}/verify`, { headers }), `${shared}/verify`, `${kind} of /shared/<sid>/verify`);
  }
  // The verify page posts the token as JSON; guests have no session, so no XSRF.
  const verified = await guest.post(`${shared}/verify`, { data: { token: share.token } });
  expect(verified.status(), `verify: ${await verified.text()}${tokenLimitNote(verified)}`).toBe(200);
  const viewer = `${shared}/file/${rel(FILE_PATH)}`;
  for (const [kind, headers] of PAGE_LOADS) {
    await expectPage(await guest.get(shared, { headers }), shared, `${kind} of /shared/<sid> with the token`);
    // Without download=1 the file opens in its viewer page; with it, the file itself.
    await expectPage(await guest.get(viewer, { headers }), viewer, `${kind} of /shared/<sid>/file/…`);
    const file = await guest.get(`${viewer}?download=1`, { headers });
    expect(file.status(), `${kind} of /shared/<sid>/file/…?download=1`).toBe(200);
    expect(await file.text(), `${kind} of /shared/<sid>/file/…?download=1`).toBe(TEXT);
  }
});

test('link: /shared/<sid> and /shared/<sid>/file/* open for ben, who it is shared with', async () => {
  const share = need(fx.share);
  const viewer = `/shared/${share.id}/file/${rel(FILE_PATH)}`;
  await pageLoadsInEachLook(fx.ben, 'ben', [
    [`/shared/${share.id}`, `/shared/${share.id}`],
    [viewer, viewer],
  ]);
});

test('link: /chat?c=…&call_action=… (a call notification) opens chat', async () => {
  const query = new URLSearchParams({
    c: need(fx.conversation),
    call_action: 'accept',
    call_id: `probe-${RUN}`,
    call_mode: 'audio',
    call_from: 'Ben Brooks',
  });
  await pageLoadsInEachLook(fx.ana, 'ana', [[`/chat?${query.toString()}`, '/chat']]);
});

test('link: /meet/<slug> and /meet?id= open the meeting', async () => {
  const meet = need(fx.meet);
  await pageLoadsInEachLook(fx.ana, 'ana', [
    [`/meet/${encodeURIComponent(meet.slug)}`, `/meet/${encodeURIComponent(meet.slug)}`],
    [`/meet?id=${encodeURIComponent(meet.id)}`, '/meet'],
  ]);
});

test('link: /lists/<id>/preview?item= and /lists?id=&note= open the list', async () => {
  const list = need(fx.list);
  await pageLoadsInEachLook(fx.ana, 'ana', [
    [`/lists/${list.id}/preview?item=${encodeURIComponent(list.item)}`, `/lists/${list.id}/preview`],
    [`/lists?id=${encodeURIComponent(list.id)}&note=${encodeURIComponent(list.item)}`, '/lists'],
  ]);
});

test('link: /polls?id= opens the poll', async () => {
  await pageLoadsInEachLook(fx.ana, 'ana', [[`/polls?id=${encodeURIComponent(need(fx.poll))}`, '/polls']]);
});

test('link: /search?path= opens search', async () => {
  need(fx.dir);
  await pageLoadsInEachLook(fx.ana, 'ana', [[`/search?path=${encodeURIComponent(DIR)}`, '/search']]);
});

/**
 * A plugin's page answers HTML in each look when the plugin's flag is on. The kit's
 * production-like flags keep gitlab_integration and onedrive_browser off, and a probe must
 * not turn them on: /admin/api/feature-flags saves every flag from the answering worker's
 * memory, which on the kit predates the seed, so it would undo the seeded flags. With the
 * flag off, the URL must still answer (the plugin's own refusal, not 404/5xx). To see the
 * pages, seed with AIRD_STAGING_FLAGS=gitlab_integration=1,onedrive_browser=1 first.
 */
async function pluginPage(flag: string, url: string, path: string): Promise<void> {
  const features = await jsonOf<Record<string, unknown>>(await fx.ana.get('/api/features', { headers: ANDROID }), 'GET /api/features');
  if (features[flag] === true) {
    await pageLoadsInEachLook(fx.ana, 'ana', [[url, path]]);
    return;
  }
  test.info().annotations.push({ type: 'not exercised', description: `${flag} is off here, so ${url} cannot show its page` });
  for (const [kind, headers] of PAGE_LOADS) {
    const response = await fx.ana.get(url, { headers });
    expect(response.status(), `${kind} of ${url} with ${flag} off`).not.toBe(404);
    expect(response.status(), `${kind} of ${url} with ${flag} off`).toBeLessThan(500);
  }
}

test('link: /gitlab?path= opens the GitLab page (when the plugin is on)', async () => {
  need(fx.dir);
  await pluginPage('gitlab_integration', `/gitlab?path=${encodeURIComponent(DIR)}`, '/gitlab');
});

test('link: /onedrive-browser/callback answers (when the plugin is on, its page)', async () => {
  await pluginPage('onedrive_browser', '/onedrive-browser/callback', '/onedrive-browser/callback');
});

test('link: /login?next= and /login?logged_out=1 land on pages', async ({ playwright }) => {
  const ana = await signedIn(playwright, 'ana');
  await inEachLook(['ana'], async (look) => {
    for (const [kind, headers] of PAGE_LOADS) {
      await expectPage(await ana.get('/login?next=%2Fchat', { headers }), '/chat', `${look}, signed in, ${kind} of /login?next=/chat`);
      // Where logged_out=1 lands is Aird's choice: today the files, as Aird signs a person
      // the edge knows straight back in (LoginHandler.get, Authentik only); without
      // Authentik, its sign-in form. Either way an Aird page.
      await expectPage(await ana.get('/login?logged_out=1', { headers }), null, `${look}, signed in, ${kind} of /login?logged_out=1`);
      // Back from Authentik with no Aird session yet.
      const back = await edgeOnly(playwright, 'ana');
      await expectPage(await back.get('/login?next=%2Fchat', { headers }), '/chat', `${look}, from Authentik, ${kind} of /login?next=/chat`);
      await expectPage(await back.get('/login?logged_out=1', { headers }), null, `${look}, from Authentik, ${kind} of /login?logged_out=1`);
    }
  });
});

test('link: /admin/plugins?p= opens the plugin page for adam, the admin', async () => {
  await pageLoadsInEachLook(fx.adam, 'adam', [['/admin/plugins?p=onedrive', '/admin/plugins']]);
});

test('link: /calendar/feed/<token>.ics answers the ICS feed (calendar apps, and opened as a page)', async ({ playwright }) => {
  // A feed is not a page: whoever opens it, calendar app or browser, gets the calendar.
  const feed = need(fx.feed);
  test.info().annotations.push({ type: 'feed token', description: `from ${feed.from}` });
  const path = `/calendar/feed/${feed.token}.ics`;
  const expectFeed = async (response: APIResponse, what: string): Promise<void> => {
    expect(response.status(), what).toBe(200);
    expect(response.headers()['content-type'] ?? '', what).toContain('text/calendar');
    expect(await response.text(), what).toMatch(/^BEGIN:VCALENDAR/);
  };
  const calendarApp = await client(playwright);
  await expectFeed(await calendarApp.get(path, { headers: { Accept: 'text/calendar, */*' } }), 'a calendar app');
  for (const [kind, headers] of PAGE_LOADS) await expectFeed(await calendarApp.get(path, { headers }), `signed out, ${kind}`);
  await inEachLook(['ana'], async (look) => {
    for (const [kind, headers] of PAGE_LOADS) await expectFeed(await fx.ana.get(path, { headers }), `ana, ${look}, ${kind}`);
  });
});
