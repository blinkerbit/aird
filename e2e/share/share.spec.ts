// Share end to end on the staging kit:
// 1. ana shares two files with a code, handed over the way the old Files page
//    does (sessionStorage airdShareCreatePrefill, then /share); a signed-out
//    guest opens the link, types the code, previews the picture and downloads
//    the text file; aird-cli's way in (verify, the files-json block, a
//    download) still works.
// 2. ana opens the link to anyone, then stops sharing; the guest's link stops.
// 3. ben finds what ana shared with him under Received.
// 4. ana sends a file straight to a signed-out guest over P2P.
// Each runs on desktop and phone; every share made is deleted.
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { signIn, signInRequest, xsrfToken } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';
import { expectAccessible } from '../calendar/a11y';
import { switchOn } from '../calendar/switch-on';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
const tls = baseURL.startsWith('https:');
// Chromium hides a page's own addresses behind mDNS names, which nothing on the
// server resolves; P2P between two pages of this browser needs them plain.
const args = ['--disable-features=WebRtcHideLocalIpsWithMdns', ...(tls ? ['--ignore-certificate-errors'] : [])];
test.use({ ignoreHTTPSErrors: tls, launchOptions: { args } });

// ana's seeded files (scripts/staging/seed.py).
const NOTES = 'Documents/Meeting notes.md';
const NOTES_TEXT = '# Meeting notes\n\n- Kit first\n- Gateway next\n\n(Fake staging data.)\n';
const PICTURE = 'Photos/Harbour.png';
const TODO = 'todo.txt';

/** A signed-out browser of the same kind as the test's (a phone on the phone project). */
async function guestContext(browser: Browser): Promise<BrowserContext> {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = test.info().project.use;
  return browser.newContext({ baseURL, ignoreHTTPSErrors: tls, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch });
}

async function writeHeaders(page: Page): Promise<Record<string, string>> {
  return { 'X-XSRFToken': await xsrfToken(page.context()), Accept: 'application/json' };
}

/** Make a share the way Android does (POST /share/create, JSON). */
async function createShare(page: Page, body: Record<string, unknown>): Promise<{ id: string; url: string }> {
  const reply = await page.request.post('/share/create', { headers: await writeHeaders(page), data: body });
  expect(reply.ok(), `creating a share: HTTP ${reply.status()}`).toBe(true);
  return (await reply.json()) as { id: string; url: string };
}

async function revoke(page: Page, id: string): Promise<void> {
  const reply = await page.request.post(`/share/revoke?id=${encodeURIComponent(id)}`, { headers: await writeHeaders(page) });
  expect([200, 404], `revoking share ${id}`).toContain(reply.status());
}

/** The share id from a /shared/<id> link. */
function idOf(link: string): string {
  const match = /\/shared\/([\w-]+)$/.exec(new URL(link, baseURL).pathname);
  if (!match?.[1]) throw new Error(`not a share link: ${link}`);
  return match[1];
}

/** What aird-cli reads from a share's page (aird/cli/session.py share_file_paths). */
function filesJson(page: string): unknown {
  const start = page.indexOf('id="files-json"');
  const open = page.indexOf('>', start);
  const end = page.indexOf('</script>', open);
  if (start < 0 || open < 0 || end < 0) return null;
  return JSON.parse(page.slice(open + 1, end).trim()) as unknown;
}

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['share']));

test('a guest opens a link with its code; aird-cli reads the same share', async ({ page, context, browser, playwright }) => {
  test.setTimeout(150_000);
  let id: string | null = null;
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(baseURL).origin });
  await signIn(page, 'ana', '/share');
  await expect(page.getByRole('heading', { level: 1, name: 'Share' })).toBeVisible({ timeout: 20_000 });
  try {
    // The old Files page hands its selection over in sessionStorage.
    await page.evaluate((paths) => sessionStorage.setItem('airdShareCreatePrefill', JSON.stringify({ paths, created_at: Date.now() })), [NOTES, PICTURE]);
    await page.goto('/share');
    const create = page.getByRole('dialog', { name: 'Share' });
    await expect(create.getByText('Meeting notes.md')).toBeVisible({ timeout: 20_000 });
    await expect(create.getByText('Harbour.png')).toBeVisible();
    // One more from the Files picker.
    await create.getByRole('button', { name: 'Add files or folders' }).click();
    const picker = page.getByRole('dialog', { name: 'Pick what to share' });
    // A file is one row to tick (folders have a tick and open on their name).
    await picker.getByRole('button', { name: /^todo\.txt/ }).click();
    await picker.getByRole('button', { name: 'Share 1 item', exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(create.getByText(TODO, { exact: true })).toBeVisible();
    await expectAccessible(page, 'new share');
    await create.getByRole('button', { name: 'Create link', exact: true }).click();

    const ready = page.getByRole('dialog', { name: 'Link ready' });
    const link = await ready.getByRole('textbox', { name: 'Link', exact: true }).inputValue();
    const code = await ready.getByRole('textbox', { name: 'Access code', exact: true }).inputValue();
    id = idOf(link);
    expect(code).toMatch(/^\S{4,}$/);
    await ready.getByRole('button', { name: 'Copy link and code' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${link}\nAccess code: ${code}`);
    await ready.getByRole('button', { name: 'Done', exact: true }).click();
    // The new share opens (beside the list on desktop, on its own on a phone).
    await expect(page).toHaveURL(new RegExp(`/share\\?id=${id}$`));
    const opened = page.getByRole('article', { name: /Meeting notes\.md/ });
    await expect(opened.getByRole('textbox', { name: 'Access code' })).toHaveValue(code);

    // A guest: the code page, a wrong code, the right one, the list.
    const guest = await guestContext(browser);
    try {
      const view = await guest.newPage();
      await view.goto(link);
      await expect(view).toHaveURL(new RegExp(`/shared/${id}/verify$`));
      await expect(view.getByRole('heading', { name: 'Enter the access code' })).toBeVisible();
      await expectAccessible(view, 'guest: access code');
      const field = view.getByRole('textbox', { name: 'Access code' });
      await field.fill('not-the-code');
      await field.press('Enter');
      await expect(view.getByText("That code isn't right. Check it and try again.")).toBeVisible();
      await field.fill(code);
      await view.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(view).toHaveURL(new RegExp(`/shared/${id}$`));
      await expect(view.getByText('3 files', { exact: false }).first()).toBeVisible();
      await expectAccessible(view, 'guest: file list');

      // The picture opens over the list, from the share's raw file.
      await view.getByRole('button', { name: 'Harbour.png', exact: true }).click();
      const preview = view.getByRole('dialog', { name: 'Harbour.png' });
      const picture = preview.getByRole('img', { name: 'Harbour.png' });
      await expect(picture).toBeVisible();
      await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(320);
      await preview.getByRole('button', { name: 'Close' }).first().click();
      await expect(preview).toBeHidden();

      // The text file downloads whole.
      const [download] = await Promise.all([view.waitForEvent('download'), view.getByRole('link', { name: 'Download Meeting notes.md' }).click()]);
      expect(download.suggestedFilename()).toBe('Meeting notes.md');
      const saved = await download.createReadStream();
      const chunks: Buffer[] = [];
      for await (const chunk of saved) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).toString('utf8')).toBe(NOTES_TEXT);
    } finally {
      await guest.close();
    }

    // aird-cli: verify with JSON, read files-json from the page, download a file.
    const cli = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: tls });
    try {
      await cli.get('/shared/' + id + '/verify');
      const state = await cli.storageState();
      const xsrf = state.cookies.find((cookie) => cookie.name === '_xsrf')?.value ?? '';
      const wrong = await cli.post(`/shared/${id}/verify`, { data: { token: 'nope' }, headers: { 'X-XSRFToken': xsrf } });
      expect(wrong.status()).toBe(403);
      expect(await wrong.json()).toMatchObject({ error: expect.any(String) });
      const verified = await cli.post(`/shared/${id}/verify`, { data: { token: code }, headers: { 'X-XSRFToken': xsrf } });
      expect(verified.status()).toBe(200);
      expect(await verified.json()).toEqual({ success: true });
      const listing = await cli.get(`/shared/${id}`);
      expect(listing.status()).toBe(200);
      expect(filesJson(await listing.text())).toEqual(expect.arrayContaining([NOTES, PICTURE, TODO]));
      expect(filesJson(await listing.text())).toHaveLength(3);
      const file = await cli.get(`/shared/${id}/file/${NOTES.split('/').map(encodeURIComponent).join('/')}?download=1`);
      expect(file.status()).toBe(200);
      expect(await file.text()).toBe(NOTES_TEXT);
    } finally {
      await cli.dispose();
    }
  } finally {
    if (id) await revoke(page, id);
  }
});

test('ana opens a link to anyone, then stops sharing it', async ({ page, browser }) => {
  test.setTimeout(90_000);
  await signIn(page, 'ana', '/share');
  const made = await createShare(page, { paths: [NOTES], share_type: 'static' });
  try {
    await page.goto(`/share?id=${made.id}`);
    const detail = page.getByRole('article', { name: /Meeting notes\.md/ });
    await expect(detail).toBeVisible({ timeout: 20_000 });
    await detail.getByRole('radio', { name: /Anyone with the link/ }).check();
    await detail.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved')).toBeVisible();
    await expectAccessible(page, 'share details');

    const guest = await guestContext(browser);
    try {
      const view = await guest.newPage();
      await view.goto(`/shared/${made.id}`);
      await expect(view.getByRole('link', { name: 'Download Meeting notes.md' })).toBeVisible({ timeout: 20_000 });

      await detail.getByRole('button', { name: 'Stop sharing', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: 'Stop sharing?' });
      await confirm.getByRole('button', { name: 'Stop sharing', exact: true }).click();
      await expect(page.getByText('Link turned off')).toBeVisible();

      const reply = await view.goto(`/shared/${made.id}`);
      expect(reply?.status()).toBe(404);
      await expect(view.getByRole('heading', { name: "This link doesn't work" })).toBeVisible();
      await expectAccessible(view, 'guest: link gone');
    } finally {
      await guest.close();
    }
  } finally {
    await revoke(page, made.id);
  }
});

test('ben finds what ana shared with him under Received', async ({ page, browser }) => {
  test.setTimeout(90_000);
  await signIn(page, 'ana', '/share');
  const made = await createShare(page, { paths: [PICTURE], allowed_users: ['ben'], disable_token: true });
  const ben = await browser.newContext({ baseURL, ignoreHTTPSErrors: tls });
  try {
    const view = await ben.newPage();
    await signIn(view, 'ben', '/share?view=received');
    const item = view.getByRole('button', { name: /Harbour\.png/ }).first();
    await expect(item).toBeVisible({ timeout: 20_000 });
    await expectAccessible(view, 'received');
    // A shared link opens in a new tab, where ben is signed in and named.
    const [opened] = await Promise.all([view.waitForEvent('popup'), item.click()]);
    await expect(opened).toHaveURL(new RegExp(`/shared/${made.id}$`));
    await expect(opened.getByText('Shared by ana', { exact: false })).toBeVisible({ timeout: 20_000 });
  } finally {
    await ben.close();
    await revoke(page, made.id);
  }
});

test('ana sends a file straight to a guest over P2P', async ({ page, browser, playwright }) => {
  test.setTimeout(120_000);
  const probe = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: tls });
  try {
    await signInRequest(probe, 'ana');
    const access = await probe.get('/api/share/p2p/access', { headers: { Accept: 'application/json' } });
    expect(access.status(), 'P2P is on in the staging kit (feature p2p_transfer)').toBe(200);
  } finally {
    await probe.dispose();
  }

  await signIn(page, 'ana', '/p2p');
  await expect(page.getByRole('heading', { name: 'Send files directly' })).toBeVisible({ timeout: 20_000 });
  const body = `P2P test ${Date.now()}\n`.repeat(2000);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose files' }).first().click()]);
  await chooser.setFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from(body) });
  await expect(page.getByText('hello.txt')).toBeVisible();
  await page.getByRole('switch', { name: 'Let people without an account receive' }).check();
  await page.getByRole('button', { name: 'Create link', exact: true }).click();
  const link = await page.getByRole('textbox', { name: 'Link to receive' }).inputValue();
  expect(link).toMatch(/\/p2p\?room=[\w-]{8,}$/);
  await expectAccessible(page, 'p2p: sending');

  const guest = await guestContext(browser);
  try {
    const view = await guest.newPage();
    await view.goto(link);
    await expect(view.getByRole('heading', { name: 'Receive files' })).toBeVisible({ timeout: 20_000 });
    const get = view.getByRole('button', { name: 'Get', exact: true });
    await expect(get).toBeEnabled({ timeout: 30_000 });
    await expect(page.getByText('Connected to a guest. They choose which files to take.')).toBeVisible();
    await get.click();
    const save = view.getByRole('link', { name: 'Save' });
    await expect(save).toBeVisible({ timeout: 30_000 });
    await expectAccessible(view, 'p2p: received');
    const [download] = await Promise.all([view.waitForEvent('download'), save.click()]);
    expect(download.suggestedFilename()).toBe('hello.txt');
    const chunks: Buffer[] = [];
    for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(body);
    await expect(page.getByText('Sent', { exact: true })).toBeVisible();
  } finally {
    await guest.close();
  }
  await page.getByRole('button', { name: 'Stop sending' }).click();
});
