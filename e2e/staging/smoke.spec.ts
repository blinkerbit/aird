// Smoke test of the staging kit with today's UI: the fake Authentik edge signs
// people in and lets guests into booking, the seed is there, seeded mail is
// reachable through Aird, and calls are on only with the kit's fake LiveKit.
import { expect, test } from '@playwright/test';
import { signIn, xsrfToken } from './auth';
import { kitInfo, stagingBaseURL } from './kit';

// e2e/playwright.config.ts already runs full Chromium against this checkout's kit.
const baseURL = stagingBaseURL();
// The kit's TLS edge (base_url_tls) has a certificate from Caddy's internal CA. Over
// TLS, the switch lets Chrome register the service worker, and ignoreHTTPSErrors
// covers Playwright's own API requests.
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

test('ana sees her seeded files', async ({ page }) => {
  await signIn(page, 'ana', '/files/');
  await expect(page).toHaveTitle(/Aird/);
  await expect(page.getByText('Documents', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText('Photos', { exact: true }).filter({ visible: true }).first()).toBeVisible();
});

test('ana sees her seeded chats', async ({ page }) => {
  await signIn(page, 'ana', '/chat');
  await expect(page).toHaveTitle(/Chat · Aird/);
  const list = page.getByRole('listbox', { name: 'Conversations' });
  for (const name of ['Q3 planning', 'Ben Brooks', 'Cleo Chen', 'Adam Admin']) {
    // The list loads after the page. Under load on this shared server (production,
    // other sessions' tests) the phone profile has needed more than 5 s.
    await expect(list.getByText(name).filter({ visible: true }).first()).toBeVisible({ timeout: 15_000 });
  }
});

// AIRD_STAGING_FAKE_LIVEKIT=1 on up.sh turns calls on (LiveKit is the slot's dead
// end, so nobody can join); without it Aird says calls are not configured.
test("calls follow the kit's LiveKit choice", async ({ page }) => {
  await signIn(page, 'ana', '/files/');
  const ring = await page.request.get('/api/chat/call-ring', { headers: { Accept: 'application/json' } });
  expect(ring.status()).toBe(kitInfo().livekit === 'fake' ? 200 : 503);
});

/** Subjects (or their starts) of mail the seed puts in ana's inbox. */
const SEEDED = ['Q3 planning', 'The Weekly Harbour', 'Invitation: Design review'];

test('ana reads seeded mail through Aird', async ({ page }) => {
  await signIn(page, 'ana', '/files/');
  const session = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
  const isJson = (session.headers()['content-type'] ?? '').includes('json');
  test.skip(
    !session.ok() || !isJson,
    `no mail gateway here (HTTP ${session.status()}): it needs a checkout with aird/next/mail and ` +
      'the mail_gateway flag (seeded on; see scripts/staging/README.md)',
  );
  const { apiUrl, primaryAccounts } = (await session.json()) as {
    apiUrl: string;
    primaryAccounts: Record<string, string>;
  };
  const accountId = primaryAccounts['urn:ietf:params:jmap:mail'];
  const reply = await page.request.post(apiUrl, {
    headers: { 'Content-Type': 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) },
    data: {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        // By subject: every e2e run on a slot adds mail, so the seeded messages
        // soon fall out of the newest 50.
        ['Email/query', { accountId, filter: { operator: 'OR', conditions: SEEDED.map((subject) => ({ subject })) },
          sort: [{ property: 'receivedAt', isAscending: false }], limit: 50 }, 'q'],
        ['Email/get', { accountId, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: ['subject', 'from'] }, 'g'],
      ],
    },
  });
  expect(reply.ok()).toBe(true);
  const body = (await reply.json()) as { methodResponses: [string, { list?: { subject: string }[] }, string][] };
  const subjects = body.methodResponses[1]?.[1].list?.map((e) => e.subject) ?? [];
  expect(subjects).toContain('Q3 planning');
  expect(subjects).toContain('Re: Q3 planning');
  expect(subjects.some((s) => s.startsWith('The Weekly Harbour'))).toBe(true);
  expect(subjects.some((s) => s.startsWith('Invitation: Design review'))).toBe(true);
});

test('the edge ignores forged identity headers', async ({ browser }) => {
  // Signed in as ana, a request that claims to be ben must still be ana.
  const context = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: tls,
    extraHTTPHeaders: { 'X-authentik-username': 'ben', 'X-Aird-Authentik-Secret': 'guessed' },
  });
  const page = await context.newPage();
  await signIn(page, 'ana', '/chat');
  const reply = await page.request.get('/api/chat/conversations');
  const { conversations } = (await reply.json()) as { conversations: { request?: string | null }[] };
  // Only ana has adam's pending request; ben has two chats and no request.
  expect(conversations.some((c) => c.request === 'incoming')).toBe(true);
  await context.close();
});

test('someone outside the aird group is refused at the edge', async ({ page }) => {
  const response = await page.goto(`/__staging/login?user=eve&rd=${encodeURIComponent('/files/')}`);
  expect(response?.status()).toBe(403);
  expect(kitInfo().outsiders).toContain('eve');
  // Like Authentik, which never gives her a session for Aird: on booking she is a guest.
  const guest = await page.request.get('/book/no-such-page', { maxRedirects: 0 });
  expect(guest.status()).toBe(404);
  expect(await guest.text()).toContain('data-view="missing"');
});

// Booking's guest pages and public API pass the edge unsigned, the way the live
// Authentik provider lets them through from go-live; the owner API does not.
test('guests reach booking through the edge, its owner API needs sign-in', async ({ request }) => {
  const page = await request.get('/book/no-such-page', { maxRedirects: 0 });
  expect(page.status()).toBe(404);
  // Booking's own guest shell answered: Aird, not the edge's sign-in redirect.
  expect(await page.text()).toContain('data-view="missing"');
  const api = await request.get('/api/book/pages/no-such-page', { maxRedirects: 0 });
  expect(api.status()).toBe(404);
  expect(api.headers()['location']).toBeUndefined();
  expect(api.headers()['content-type']).toContain('json');
  for (const path of ['/api/book/my/', '/api/book/my/pages', '/api/book/%6Dy/pages']) {
    const owner = await request.get(path, { maxRedirects: 0 });
    expect(owner.status(), path).toBe(302);
    expect(owner.headers()['location'], path).toContain('/outpost.goauthentik.io/start?rd=');
  }
});
