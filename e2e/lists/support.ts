// What the Lists, Polls, Tags and Search specs share: the kit's address, a run id
// for unique names, JSON calls as whoever a page is signed in as, a second device
// for the same test, and a throwaway folder of files.
import { type Browser, type BrowserContext, devices, expect, type Page, type TestInfo } from '@playwright/test';
import { xsrfToken } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';

export const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
export const tls = baseURL.startsWith('https:');

/** Unique per run and per project, so desktop and phone never share a name. */
export function runName(info: TestInfo): string {
  return `${Date.now().toString(36)}${info.project.name}`;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** A JSON call as the person `page` is signed in as; fails the test unless it answers 2xx. */
export async function call<T>(page: Page, method: Method, path: string, data?: unknown): Promise<T> {
  const headers = { Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) };
  const reply = await page.request.fetch(path, { method, headers, ...(data === undefined ? {} : { data }) });
  expect(reply.ok(), `${method} ${path}: HTTP ${reply.status()} ${await reply.text()}`).toBe(true);
  return (await reply.json()) as T;
}

/** The same, for clean-ups: never throws, so the first failure stays the one reported. */
export async function tryCall(page: Page, method: Method, path: string, data?: unknown): Promise<void> {
  try {
    const headers = { Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) };
    await page.request.fetch(path, { method, headers, ...(data === undefined ? {} : { data }) });
  } catch {
    // The page may be gone already; the next run's names don't clash.
  }
}

/** A second device for the test: a phone when this project is the desktop, else a desktop. */
export function otherDevice(browser: Browser, info: TestInfo): Promise<BrowserContext> {
  const device = info.project.name === 'phone' ? devices['Desktop Chrome'] : devices['Pixel 7'];
  return browser.newContext({ ...device, baseURL, ignoreHTTPSErrors: tls });
}

/** A folder at the top of the person's files with these text files in it, the way Android uploads. */
export async function makeFolder(page: Page, folder: string, files: Readonly<Record<string, string>>): Promise<void> {
  const write = { Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) };
  const made = await page.request.post('/mkdir', { form: { parent: '', name: folder }, headers: write });
  expect(made.ok(), `mkdir ${folder}: HTTP ${made.status()}`).toBe(true);
  for (const [name, text] of Object.entries(files)) {
    const sent = await page.request.post('/upload', {
      data: Buffer.from(text, 'utf8'),
      headers: {
        ...write,
        'X-Upload-Dir': encodeURIComponent(folder),
        'X-Upload-Filename': encodeURIComponent(name),
        'Content-Type': 'application/octet-stream',
      },
    });
    expect(sent.status(), `upload ${folder}/${name}: ${await sent.text()}`).toBe(200);
  }
}

export async function removeFolder(page: Page, folder: string): Promise<void> {
  try {
    const write = { Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) };
    await page.request.post('/delete', { form: { path: folder, recursive: '1' }, headers: write });
  } catch {
    // As in tryCall.
  }
}
