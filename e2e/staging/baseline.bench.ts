// Speed baseline of today's UI on a phone, for the rebuild's speed gate ("every
// section at least as fast as today's page"): first load and section switch for
// /files/, /chat and /lists, with their JS and CSS transfer sizes.
//
//   scripts/staging/up.sh /home/vis/aird-next-baseline        # a clean worktree of main
//   AIRD_BASELINE_CHECKOUT=/home/vis/aird-next-baseline nice -n 10 ionice -c3 \
//     npx playwright test -c e2e/staging/baseline.config.ts
//
// It writes e2e/staging/baseline.json (the numbers and the method). Options:
// AIRD_BASELINE_RUNS (default 5) and AIRD_BASELINE_OUT. The file name keeps it out
// of the normal e2e run, which only picks up *.spec.ts.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, devices, expect, test } from '@playwright/test';
import type { BrowserContext, CDPSession, Cookie, Page } from '@playwright/test';
import { checkoutRoot, kitInfo } from './kit';

declare global {
  interface Window {
    __airdBench?: { ready: number | null; lcp: number | null };
  }
}

type SectionKey = 'files' | 'chat' | 'lists';
interface Section {
  key: SectionKey;
  path: string;
  /** The section is ready when an element matching `selector` with exactly `text` is visible. */
  selector: string;
  text: string;
}

const SECTIONS: Section[] = [
  { key: 'files', path: '/files/', selector: '.file-name', text: 'Documents' }, // server-rendered listing
  { key: 'chat', path: '/chat', selector: '.chat-conv-name', text: 'Q3 planning' }, // conversation list, client-rendered
  { key: 'lists', path: '/lists', selector: '.ub-list-open', text: 'Groceries' }, // lists, client-rendered
];

/** DevTools' "Slow 4G" preset in bytes per second; with the 4× CPU slowdown it is Lighthouse's mobile profile. */
const NETWORK = { offline: false, latency: 562.5, downloadThroughput: 180_000, uploadThroughput: 84_375 };
const CPU_RATE = 4;
const RUNS = Number(process.env.AIRD_BASELINE_RUNS ?? 5);
const SETTLE_MS = 2_000;
const LOAD_TIMEOUT = 120_000;
const OUT = process.env.AIRD_BASELINE_OUT ?? path.join(__dirname, 'baseline.json');

const phoneDevice = devices['Pixel 7'];
if (!phoneDevice) throw new Error("Playwright has no 'Pixel 7' device descriptor");
const PHONE = phoneDevice;

// ---------------------------------------------------------------- in the page

/** Runs in every page before its own scripts: notes when the section's content is first on screen, and LCP. */
function readyProbe(sections: { path: string; selector: string; text: string }[]): void {
  if (window.top !== window) return;
  const state: { ready: number | null; lcp: number | null } = { ready: null, lcp: null };
  window.__airdBench = state;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.lcp = entry.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {
    // no LCP in this browser
  }
  const want = sections.find((s) => s.path === location.pathname);
  if (!want) return;
  let queued = false;
  const check = (): void => {
    queued = false;
    if (state.ready !== null) return;
    const found = document.querySelectorAll(want.selector);
    for (let i = 0; i < found.length; i++) {
      const el = found[i];
      if (el && el.textContent?.trim() === want.text && el.checkVisibility()) {
        state.ready = performance.now();
        observer.disconnect();
        return;
      }
    }
  };
  const observer = new MutationObserver(() => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(check);
    }
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden'],
  });
}

// ---------------------------------------------------------------- traffic

type Kind = 'html' | 'js' | 'css' | 'font' | 'image' | 'json' | 'other';

function kindOf(mime: string | undefined, url: string): Kind {
  const m = (mime ?? '').toLowerCase();
  if (m.includes('javascript') || m.includes('ecmascript')) return 'js';
  if (m.includes('text/css')) return 'css';
  if (m.includes('text/html')) return 'html';
  if (m.startsWith('font/') || m.includes('woff')) return 'font';
  if (m.startsWith('image/')) return 'image';
  if (m.includes('json')) return 'json';
  const file = new URL(url).pathname;
  if (/\.m?js$/.test(file)) return 'js';
  if (file.endsWith('.css')) return 'css';
  if (/\.woff2?$/.test(file)) return 'font';
  return 'other';
}

/** The parts of CDP Network events the bench reads. */
interface NetParams {
  requestId: string;
  request?: { url: string };
  response?: {
    mimeType: string;
    fromServiceWorker?: boolean;
    fromDiskCache?: boolean;
    fromPrefetchCache?: boolean;
    protocol?: string;
  };
  encodedDataLength?: number;
}

interface Req {
  url: string;
  kind: Kind;
  bytes: number;
  viaWorker: boolean;
  /** Served by the browser's memory or disk cache (for a worker request: no network either). */
  cached: boolean;
  protocol: string;
}

/** Requests and their network bytes, and where the requests were answered. */
interface Bytes {
  requests: number;
  bytes: number;
  /** Fetched over the network by the page itself. */
  network: number;
  /** Fetched over the network by the service worker on the page's behalf. */
  worker: number;
  /** Answered by the service worker without the network (its Cache Storage or the HTTP cache). */
  workerCache: number;
  /** Answered by the browser's memory or disk cache before reaching the worker. */
  browserCache: number;
}
type Source = 'network' | 'worker' | 'workerCache' | 'browserCache';
const SOURCES: Source[] = ['network', 'worker', 'workerCache', 'browserCache'];
const noBytes = (): Bytes => ({ requests: 0, bytes: 0, network: 0, worker: 0, workerCache: 0, browserCache: 0 });

interface TrafficSummary {
  kinds: Partial<Record<Kind, Bytes>>;
  total: Bytes;
  /** Fetched by the service worker without the page asking (cache warming). */
  background: Bytes;
  protocols: Record<string, number>;
}

/**
 * Where a page request was answered, and the network bytes and protocol that
 * cost. A request the service worker answered is matched to the worker's own
 * fetch of the same URL that no earlier page request has claimed (`used`).
 */
interface Served {
  source: Source;
  bytes: number;
  protocol: string;
}

function servedBy(req: Req, fetchedByWorker: Map<string, Req[]>, used: Set<Req>): Served {
  if (req.cached) return { source: 'browserCache', bytes: 0, protocol: '' };
  if (!req.viaWorker) return { source: 'network', bytes: req.bytes, protocol: req.protocol };
  const fetched = (fetchedByWorker.get(req.url) ?? []).find((w) => !used.has(w));
  if (fetched) used.add(fetched);
  if (fetched && !fetched.cached) return { source: 'worker', bytes: fetched.bytes, protocol: fetched.protocol };
  return { source: 'workerCache', bytes: 0, protocol: '' };
}

/** The worker's requests that no page request claimed: cache warming. */
function backgroundOf(workerRequests: Iterable<Req>, used: Set<Req>): Bytes {
  const background = noBytes();
  for (const req of workerRequests) {
    if (used.has(req)) continue;
    background.requests += 1;
    if (req.cached) {
      background.workerCache += 1;
    } else {
      background.worker += 1;
      background.bytes += req.bytes;
    }
  }
  return background;
}

/**
 * What one load cost on the network. The page's own requests are counted where
 * they were really fetched: by the page, or by the service worker on its behalf
 * (the page then sees `fromServiceWorker`). Cache hits cost nothing.
 */
class Traffic {
  private readonly page = new Map<string, Req>();
  private readonly worker = new Map<string, Req>();

  reset(): void {
    this.page.clear();
    this.worker.clear();
  }

  feed(side: 'page' | 'worker', method: string, p: NetParams): void {
    const reqs = side === 'page' ? this.page : this.worker;
    if (method === 'Network.requestWillBeSent') {
      const url = p.request?.url ?? '';
      if (!url.startsWith('http')) return;
      reqs.set(p.requestId, { url, kind: kindOf(undefined, url), bytes: 0, viaWorker: false, cached: false, protocol: '' });
      return;
    }
    const req = reqs.get(p.requestId);
    if (!req) return;
    if (method === 'Network.responseReceived' && p.response) {
      req.kind = kindOf(p.response.mimeType, req.url);
      req.viaWorker = Boolean(p.response.fromServiceWorker);
      req.cached ||= Boolean(p.response.fromDiskCache || p.response.fromPrefetchCache);
      req.protocol = p.response.protocol ?? '';
    } else if (method === 'Network.requestServedFromCache') {
      req.cached = true;
    } else if (method === 'Network.loadingFinished') {
      req.bytes = p.encodedDataLength ?? 0;
    }
  }

  summary(): TrafficSummary {
    const fetchedByWorker = new Map<string, Req[]>();
    for (const req of this.worker.values()) {
      fetchedByWorker.set(req.url, [...(fetchedByWorker.get(req.url) ?? []), req]);
    }
    const used = new Set<Req>();
    const kinds: Partial<Record<Kind, Bytes>> = {};
    const total = noBytes();
    const protocols: Record<string, number> = {};
    for (const req of this.page.values()) {
      const { source, bytes, protocol } = servedBy(req, fetchedByWorker, used);
      if (bytes > 0) protocols[protocol || '?'] = (protocols[protocol || '?'] ?? 0) + 1;
      const kind = kinds[req.kind] ?? noBytes();
      kinds[req.kind] = kind;
      for (const sum of [kind, total]) {
        sum.requests += 1;
        sum.bytes += bytes;
        sum[source] += 1;
      }
    }
    const background = backgroundOf(this.worker.values(), used);
    return { kinds, total, background, protocols };
  }
}

// ---------------------------------------------------------------- browser

interface CdpMessage {
  id?: number;
  result?: unknown;
  error?: { message: string };
  method?: string;
  params?: unknown;
  sessionId?: string;
}

/**
 * A second DevTools connection to the browser. A service worker is its own
 * target, and Playwright offers no CDP session for it, so this one throttles it:
 * otherwise everything the worker fetches would skip Slow 4G.
 */
class BrowserCdp {
  private nextId = 0;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly listeners: ((message: CdpMessage) => void)[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as CdpMessage;
      if (message.id !== undefined) {
        const waiter = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result);
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
  }

  /** Chrome writes no DevToolsActivePort file for a fixed port, so ask the port itself. */
  static async connect(port: number): Promise<BrowserCdp> {
    let url = '';
    for (let i = 0; i < 100 && !url; i++) {
      try {
        const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl?: string };
        url = version.webSocketDebuggerUrl ?? '';
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!url) throw new Error(`no DevTools endpoint on 127.0.0.1:${port}`);
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error(`no DevTools connection at ${url}`)));
    });
    return new BrowserCdp(ws);
  }

  send<T>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = ++this.nextId;
    const reply = new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: (value) => resolve(value as T), reject });
    });
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return reply;
  }

  on(listener: (message: CdpMessage) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.ws.close();
  }
}

interface Phone {
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  browserCdp: BrowserCdp;
  traffic: Traffic;
  profile: string;
  workers: Set<string>;
}

/** A fresh phone: new profile (empty caches, no service worker), ana's cookies, page and worker throttled. */
async function openPhone(cookies: Cookie[], devtoolsPort: number): Promise<Phone> {
  const profile = mkdtempSync(path.join(tmpdir(), 'aird-baseline-'));
  const context = await chromium.launchPersistentContext(profile, {
    ...PHONE,
    channel: 'chromium',
    headless: true,
    ignoreHTTPSErrors: true,
    serviceWorkers: 'allow',
    // The TLS edge's certificate is Caddy's internal CA. Chrome registers a
    // service worker over an unverified certificate only with this switch.
    args: ['--ignore-certificate-errors', `--remote-debugging-port=${devtoolsPort}`],
  });
  await context.addCookies(cookies);
  await context.addInitScript(readyProbe, SECTIONS.map(({ path: p, selector, text }) => ({ path: p, selector, text })));
  const page = context.pages()[0] ?? (await context.newPage());
  const traffic = new Traffic();
  const cdp = await context.newCDPSession(page);
  cdp.on('Network.requestWillBeSent', (p) => traffic.feed('page', 'Network.requestWillBeSent', p));
  cdp.on('Network.responseReceived', (p) => traffic.feed('page', 'Network.responseReceived', p));
  cdp.on('Network.requestServedFromCache', (p) => traffic.feed('page', 'Network.requestServedFromCache', p));
  cdp.on('Network.loadingFinished', (p) => traffic.feed('page', 'Network.loadingFinished', p));
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', NETWORK);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });

  const browserCdp = await BrowserCdp.connect(devtoolsPort);
  const workers = new Set<string>(); // DevTools sessions of service workers
  const seen = new Set<string>();
  const attach = async (targetId: string): Promise<void> => {
    const { sessionId } = await browserCdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    workers.add(sessionId);
    await browserCdp.send('Network.enable', {}, sessionId);
    await browserCdp.send('Network.emulateNetworkConditions', NETWORK, sessionId);
    await browserCdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE }, sessionId).catch(() => undefined);
  };
  browserCdp.on((message) => {
    if (message.sessionId && workers.has(message.sessionId) && message.method?.startsWith('Network.')) {
      traffic.feed('worker', message.method, message.params as NetParams);
      return;
    }
    if (message.method === 'Target.targetCreated' || message.method === 'Target.targetInfoChanged') {
      const info = (message.params as { targetInfo: { targetId: string; type: string } }).targetInfo;
      if (info.type === 'service_worker' && !seen.has(info.targetId)) {
        seen.add(info.targetId);
        void attach(info.targetId);
      }
    }
  });
  await browserCdp.send('Target.setDiscoverTargets', { discover: true });
  return { context, page, cdp, browserCdp, traffic, profile, workers };
}

async function closePhone(phone: Phone): Promise<void> {
  phone.browserCdp.close();
  await phone.context.close();
  rmSync(phone.profile, { recursive: true, force: true });
}

// ---------------------------------------------------------------- one load

interface Sample {
  trigger: 'goto' | 'tap';
  /** The new page was served through the service worker. */
  controlled: boolean;
  ttfb: number | null;
  fcp: number | null;
  lcp: number | null;
  /** Ms from navigation start until the section's content was on screen. */
  ready: number;
  /** The same, from the moment the bench started the tap or goto. */
  readyFromTrigger: number;
  domContentLoaded: number | null;
  load: number | null;
  traffic: TrafficSummary;
}

async function measure(phone: Phone, start: () => Promise<'goto' | 'tap'>): Promise<Sample> {
  const { page, traffic } = phone;
  traffic.reset();
  const startedAt = Date.now();
  const trigger = await start();
  await page.waitForFunction(() => window.__airdBench?.ready != null, undefined, { timeout: LOAD_TIMEOUT, polling: 200 });
  await page.waitForFunction(() => document.readyState === 'complete', undefined, { timeout: LOAD_TIMEOUT, polling: 200 });
  await page.waitForTimeout(SETTLE_MS);
  const t = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return {
      timeOrigin: performance.timeOrigin,
      controlled: Boolean(navigator.serviceWorker?.controller),
      ttfb: nav ? nav.responseStart : null,
      fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
      lcp: window.__airdBench?.lcp ?? null,
      ready: window.__airdBench?.ready ?? -1,
      domContentLoaded: nav ? nav.domContentLoadedEventEnd : null,
      load: nav ? nav.loadEventEnd : null,
    };
  });
  const round = (v: number | null): number | null => (v === null ? null : Math.round(v));
  return {
    trigger,
    controlled: t.controlled,
    ttfb: round(t.ttfb),
    fcp: round(t.fcp),
    lcp: round(t.lcp),
    ready: Math.round(t.ready),
    readyFromTrigger: Math.round(t.timeOrigin + t.ready - startedAt),
    domContentLoaded: round(t.domContentLoaded),
    load: round(t.load),
    traffic: traffic.summary(),
  };
}

function gotoSection(page: Page, base: string, section: Section): () => Promise<'goto'> {
  return async () => {
    await page.goto(base + section.path, { waitUntil: 'commit', timeout: LOAD_TIMEOUT });
    return 'goto';
  };
}

/** Tap the section's link in the header when the phone layout shows one; else go there (Lists sits in a menu). */
function switchTo(page: Page, base: string, section: Section): () => Promise<'goto' | 'tap'> {
  return async () => {
    const link = page.locator(`a[href="${section.path}"]`).filter({ visible: true }).first();
    if ((await link.count()) > 0) {
      await Promise.all([
        page.waitForURL((url) => url.pathname === section.path, { waitUntil: 'commit', timeout: LOAD_TIMEOUT }),
        link.tap(),
      ]);
      return 'tap';
    }
    return gotoSection(page, base, section)();
  };
}

/** One fetch through the service worker; at least the 562.5 ms latency when the worker is throttled. */
async function workerFetchMs(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const started = performance.now();
    await (await fetch(`/static/js/aird-core.js?v=bench-${Math.random()}`)).arrayBuffer();
    return Math.round(performance.now() - started);
  });
}

// ---------------------------------------------------------------- report

interface Stat {
  median: number;
  min: number;
  max: number;
}

function stat(values: (number | null)[]): Stat | null {
  const v = values.filter((x): x is number => x !== null && x >= 0).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 ? (v[mid] ?? 0) : Math.round(((v[mid - 1] ?? 0) + (v[mid] ?? 0)) / 2);
  return { median, min: v[0] ?? 0, max: v[v.length - 1] ?? 0 };
}

function bytesStat(samples: Sample[], pick: (s: TrafficSummary) => Bytes | undefined) {
  const of = (field: keyof Bytes): Stat | null => stat(samples.map((s) => pick(s.traffic)?.[field] ?? 0));
  return {
    requests: of('requests'),
    bytes: of('bytes'),
    servedBy: Object.fromEntries(SOURCES.map((source) => [source, of(source)?.median ?? 0])),
  };
}

function report(samples: Sample[]) {
  return {
    trigger: [...new Set(samples.map((s) => s.trigger))].join(', '),
    controlledByServiceWorkerAfterLoad: `${samples.filter((s) => s.controlled).length} of ${samples.length}`,
    readyMs: stat(samples.map((s) => s.ready)),
    readyFromTriggerMs: stat(samples.map((s) => s.readyFromTrigger)),
    ttfbMs: stat(samples.map((s) => s.ttfb)),
    fcpMs: stat(samples.map((s) => s.fcp)),
    lcpMs: stat(samples.map((s) => s.lcp)),
    domContentLoadedMs: stat(samples.map((s) => s.domContentLoaded)),
    loadMs: stat(samples.map((s) => s.load)),
    protocols: samples[0]?.traffic.protocols ?? {},
    js: bytesStat(samples, (t) => t.kinds.js),
    css: bytesStat(samples, (t) => t.kinds.css),
    html: bytesStat(samples, (t) => t.kinds.html),
    allRequests: bytesStat(samples, (t) => t.total),
    serviceWorkerBackground: bytesStat(samples, (t) => t.background),
  };
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// ---------------------------------------------------------------- the bench

test("speed baseline of today's UI on a phone", async () => {
  const checkout = process.env.AIRD_BASELINE_CHECKOUT;
  if (!checkout) {
    throw new Error('Set AIRD_BASELINE_CHECKOUT to a clean worktree of main whose staging kit is up (scripts/staging/up.sh <it>).');
  }
  const kit = kitInfo(checkout);
  const base = kit.base_url_tls;
  const devtoolsPort = kit.ports.edge + 7; // unused in the slot's range; the bench is the only user, one run at a time
  const dirty = git(checkout, 'status', '--porcelain');
  expect(dirty, `${checkout} must be a clean checkout`).toBe('');

  // Signed in once; every measured profile starts from these cookies only.
  const signer = await chromium.launch({ channel: 'chromium', args: ['--ignore-certificate-errors'] });
  const browserVersion = signer.version();
  const signIn = await signer.newContext({ ...PHONE, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  const signInPage = await signIn.newPage();
  await signInPage.goto(`${base}/__staging/login?user=ana&rd=${encodeURIComponent('/files/')}`);
  await expect(signInPage).toHaveURL(/\/files\/$/);
  const cookies = await signIn.cookies();
  await signer.close();

  const firstLoads: Record<SectionKey, Sample[]> = { files: [], chat: [], lists: [] };
  const switches: Record<SectionKey, Sample[]> = { files: [], chat: [], lists: [] };
  const workerChecks: number[] = [];
  const [files, chat, lists] = SECTIONS as [Section, Section, Section];

  for (let run = 0; run < RUNS; run++) {
    for (const section of SECTIONS) {
      const phone = await openPhone(cookies, devtoolsPort);
      try {
        const sample = await measure(phone, gotoSection(phone.page, base, section));
        firstLoads[section.key].push(sample);
        console.log(`run ${run + 1}/${RUNS} first load ${section.path}: ready ${sample.ready} ms`);
      } finally {
        await closePhone(phone);
      }
    }
    // Switches: one unmeasured round installs the service worker and fills its
    // cache, then files -> chat -> lists -> files is measured.
    const phone = await openPhone(cookies, devtoolsPort);
    try {
      await measure(phone, gotoSection(phone.page, base, files));
      for (let round = 0; round < 2; round++) {
        for (const section of [chat, lists, files]) {
          const sample = await measure(phone, switchTo(phone.page, base, section));
          if (round === 1) {
            switches[section.key].push(sample);
            console.log(`run ${run + 1}/${RUNS} switch to ${section.path} (${sample.trigger}): ready ${sample.ready} ms`);
          }
        }
      }
      const ms = await workerFetchMs(phone.page);
      workerChecks.push(ms);
      expect(ms, 'a fetch through the service worker must be throttled too').toBeGreaterThanOrEqual(NETWORK.latency * 0.9);
    } finally {
      await closePhone(phone);
    }
  }

  const results = Object.fromEntries(
    SECTIONS.map((s) => [
      s.key,
      { path: s.path, ready: `${s.selector} "${s.text}"`, firstLoad: report(firstLoads[s.key]), switch: report(switches[s.key]) },
    ]),
  );
  const kb = (v: number | undefined): number => Math.round((v ?? 0) / 102.4) / 10;
  const summary = Object.fromEntries(
    SECTIONS.map((s) => {
      const first = report(firstLoads[s.key]);
      const sw = report(switches[s.key]);
      return [
        s.key,
        {
          firstLoadReadyMs: first.readyMs?.median ?? null,
          firstLoadFcpMs: first.fcpMs?.median ?? null,
          switchReadyMs: sw.readyMs?.median ?? null,
          firstLoadJsKB: kb(first.js.bytes?.median),
          firstLoadJsRequests: first.js.requests?.median ?? null,
          firstLoadCssKB: kb(first.css.bytes?.median),
          switchJsKB: kb(sw.js.bytes?.median),
          switchCssKB: kb(sw.css.bytes?.median),
        },
      ];
    }),
  );

  const out = {
    what: "Speed baseline of today's UI on a phone: first load and section switch of /files/, /chat and /lists, with JS and CSS transfer sizes.",
    measuredAt: new Date().toISOString(),
    target: { checkout, commit: git(checkout, 'rev-parse', '--short', 'HEAD'), branch: 'main (detached, clean)' },
    benchCommit: git(checkoutRoot, 'rev-parse', '--short', 'HEAD'),
    summary,
    method: {
      runs: RUNS,
      statistic: 'median of the runs, with min and max; times in ms, sizes in bytes (KB = 1024 bytes in the summary)',
      browser: `Chromium ${browserVersion} (Playwright 'chromium' channel: the full browser in new headless mode, not the headless shell, which stops service workers after ~100 ms)`,
      device: `Pixel 7: ${PHONE.viewport.width}×${PHONE.viewport.height} CSS px, DPR ${PHONE.deviceScaleFactor}, touch, Android Chrome user agent`,
      cpu: `${CPU_RATE}× slowdown (CDP Emulation.setCPUThrottlingRate) on the page and on its service worker`,
      network:
        'DevTools "Slow 4G": 562.5 ms latency per request, 180,000 B/s (1.44 Mbit/s) down, 84,375 B/s (675 kbit/s) up, ' +
        'on the page and on its service worker (a second DevTools connection attaches to each worker target)',
      edge:
        `the staging kit's edge over TLS and HTTP/2 (${base}): Caddy with gzip and a fake Authentik forward_auth in front of Aird; ` +
        'production is HTTP/2 or HTTP/3 through Cloudflare. The certificate is unverified (--ignore-certificate-errors).',
      user: 'ana (seeded), signed in before measuring: each profile starts with the Authentik and Aird cookies only',
      firstLoad:
        'a fresh browser profile per sample (empty HTTP cache, no service worker, no storage) navigates straight to the section; ' +
        'the service worker installs during this load, as on a first visit',
      switch:
        'one profile per run opens /files/, makes one unmeasured round files -> chat -> lists -> files, then measures the next ' +
        'round; links are tapped where the phone header shows them (Files, Chat), Lists is opened by URL because it sits in a menu. ' +
        'Each switch is a full page load; the service worker fetches the document from the network',
      ready: 'ms from navigation start until the section\'s seeded content is visible: a MutationObserver checks each animation frame',
      metrics:
        'ttfb = responseStart, fcp = first-contentful-paint, lcp = last largest-contentful-paint candidate, ready as above, ' +
        `domContentLoaded and load from Navigation Timing; sampled ${SETTLE_MS} ms after the load event`,
      bytes:
        'network bytes (CDP encodedDataLength: compressed body plus headers) of every request the page made, counted where it was ' +
        'fetched: by the page, or by the service worker on its behalf; cache hits count 0. serviceWorkerBackground = worker fetches ' +
        'the page did not ask for (cache warming)',
      workerThrottleCheckMs: workerChecks,
    },
    results,
    readyMsPerRun: Object.fromEntries(
      SECTIONS.map((s) => [s.key, { firstLoad: firstLoads[s.key].map((x) => x.ready), switch: switches[s.key].map((x) => x.ready) }]),
    ),
    notes: [
      "The target's generated bundles (aird-core.js, core/shim.js) were built from its own sources by scripts/build_frontend.py. " +
        "share/app.js cannot be built on main (aird/static/js/share/src/create-users.js:71 redeclares `label`); none of these pages load it.",
      "npm ci fails on main (package.json and package-lock.json are out of sync), so the target got only esbuild from the bench's checkout, " +
        'the same version (0.28.2) its package.json asks for.',
      'In staging, /api/chat/call-ring answers 503 (LiveKit is off); the chat page polls it a few times.',
      "On switches, every script and stylesheet came from the browser's memory cache (servedBy.browserCache) and never reached the " +
        "service worker. In a new renderer process that cache is empty, and the worker would fetch them again from the network: it " +
        "fetches hashed scripts and stylesheets with cache: 'reload' (networkFirstAsset in aird/static/js/sw.js).",
    ],
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`wrote ${OUT}`);
  console.log(JSON.stringify(summary, null, 1));
});
