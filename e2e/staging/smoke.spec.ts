// Smoke test of the staging kit with today's UI: the fake Authentik edge signs
// people in, the seed is there, and seeded mail is reachable through Aird.
import { expect, test } from '@playwright/test';
import { signIn, xsrfToken } from './auth';
import { kitInfo, stagingBaseURL } from './kit';

const baseURL = stagingBaseURL();
// The kit's TLS edge (base_url_tls) has a certificate from Caddy's internal CA.
const tls = baseURL.startsWith('https:');

// Full Chromium in new headless mode, not Playwright's default headless shell. The
// shell stops a page's service worker about 100 ms after each start, so the fetches
// it was handling fail with net::ERR_FAILED: today's /chat list then stays empty in
// about 5 of 6 loads. Chrome keeps an idle worker for 30 s, and so does this build.
test.use({
  baseURL,
  channel: 'chromium',
  // Over TLS: the switch lets Chrome register the service worker, and
  // ignoreHTTPSErrors covers Playwright's own API requests.
  ...(tls ? { ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } } : {}),
});

test('ana sees her seeded files', async ({ page }) => {
  await signIn(page, 'ana', '/files/');
  await expect(page).toHaveTitle(/Aird/);
  await expect(page.getByText('Documents', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText('Photos', { exact: true }).filter({ visible: true }).first()).toBeVisible();
});

test('ana sees her seeded chats', async ({ page }) => {
  await signIn(page, 'ana', '/chat');
  await expect(page).toHaveTitle(/Chat · Aird/);
  const list = page.getByRole('complementary');
  for (const name of ['Q3 planning', 'Ben Brooks', 'Cleo Chen', 'Adam Admin']) {
    await expect(list.getByText(name).filter({ visible: true }).first()).toBeVisible();
  }
});

test('ana reads seeded mail through Aird', async ({ page }) => {
  await signIn(page, 'ana', '/files/');
  const session = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
  const isJson = (session.headers()['content-type'] ?? '').includes('json');
  test.skip(
    !session.ok() || !isJson,
    `no mail gateway here (HTTP ${session.status()}): it needs a checkout with aird/next/mail and ` +
      'AIRD_STAGING_FLAGS=mail_gateway=1 on up.sh',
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
        ['Email/query', { accountId, sort: [{ property: 'receivedAt', isAscending: false }], limit: 50 }, 'q'],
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
});
