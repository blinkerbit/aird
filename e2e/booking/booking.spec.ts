// Booking end to end on the staging kit: ana makes a booking page and a meeting
// type in /booking and copies its link; a signed-out guest opens the link, picks
// the first free time, gives a name and email and books; ana sees the booking
// and cancels it. A meeting type that asks ana to approve first takes a
// request instead, which ana approves. A link to nothing is a plain 404 page.
// Names are unique per run, and everything made is deleted.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { signIn, xsrfToken } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';
import { expectAccessible } from '../calendar/a11y';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

/** Cancel what is still open on the page, then delete it (its meeting types go with it). */
async function cleanUp(page: Page, pageId: string): Promise<void> {
  const headers = { 'X-XSRFToken': await xsrfToken(page.context()), Accept: 'application/json' };
  const list = await page.request.get('/api/book/my/bookings', { headers });
  if (list.ok()) {
    const { bookings } = (await list.json()) as { bookings: { id: string; state: string; page: { id: string } }[] };
    for (const booking of bookings.filter((item) => item.page.id === pageId && item.state !== 'cancelled' && item.state !== 'declined')) {
      await page.request.post(`/api/book/my/bookings/${booking.id}/cancel`, { headers, data: {} });
    }
  }
  const deleted = await page.request.delete(`/api/book/my/pages/${pageId}`, { headers });
  expect([200, 204, 404], `deleting booking page ${pageId}`).toContain(deleted.status());
}

/** As a guest who never signed in: open the link, take the first free time, book it (or, approve first, request it). */
async function bookAsGuest(browser: Browser, link: string, guest: { name: string; email: string }, request = false): Promise<void> {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: tls });
  try {
    const page = await context.newPage();
    await page.goto(link);
    const times = page.getByRole('list', { name: 'Free times' });
    const nextMonth = page.getByRole('button', { name: 'See next month' });
    // Late in a month the first free day can be in the next one.
    await expect(times.or(nextMonth)).toBeVisible({ timeout: 20_000 });
    if (await nextMonth.isVisible()) await nextMonth.click();
    await expectAccessible(page, 'guest page: free times');
    await times.getByRole('button').first().click();

    await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible();
    await expectAccessible(page, 'guest page: your details');
    await page.getByRole('textbox', { name: 'Your name', exact: true }).fill(guest.name);
    await page.getByRole('textbox', { name: 'Email', exact: true }).fill(guest.email);
    if (request) {
      await page.getByRole('button', { name: 'Request this time', exact: true }).click();
      await expect(page.getByRole('heading', { name: /^Requested — waiting for / })).toBeVisible({ timeout: 20_000 });
      await expectAccessible(page, 'guest page: requested');
      await expect(page.getByRole('link', { name: /Google/ })).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Cancel your request', exact: true })).toHaveAttribute('href', /^\/book\/manage\//);
      return;
    }
    await page.getByRole('button', { name: 'Book it', exact: true }).click();

    await expect(page.getByRole('heading', { name: "You're booked" })).toBeVisible({ timeout: 20_000 });
    await expectAccessible(page, "guest page: you're booked");
    await expect(page.getByText(`We've sent the details to ${guest.email}.`, { exact: false })).toBeVisible();
    await expect(page.getByRole('link', { name: /Google/ })).toHaveAttribute('href', /^https:\/\/calendar\.google\.com\//);
    await expect(page.getByRole('link', { name: /Apple/ })).toHaveAttribute('href', /^\/api\/book\/manage\/[\w-]+\.[\w-]+\/event\.ics$/);
  } finally {
    await context.close();
  }
}

/** A booking page with one meeting type, made in /booking; returns the page id and the type's shared link. */
async function makePage(page: Page, stamp: number, typeTitle: string, approveFirst: boolean): Promise<{ pageId: string; link: string }> {
  const slug = `e2e-${stamp}`;
  await page.getByRole('button', { name: 'New page', exact: true }).first().click();
  const pageDialog = page.getByRole('dialog', { name: 'New booking page' });
  await pageDialog.getByRole('textbox', { name: 'Name', exact: true }).fill(`E2E ${stamp}`);
  await pageDialog.getByRole('textbox', { name: 'Address', exact: true }).fill(slug);
  await pageDialog.getByRole('button', { name: 'Create page', exact: true }).click();
  await expect(page).toHaveURL(/\/booking\?page=/);
  const pageId = new URL(page.url()).searchParams.get('page');
  expect(pageId).toBeTruthy();

  await page.getByRole('button', { name: 'New meeting type', exact: true }).first().click();
  const typeDialog = page.getByRole('dialog', { name: 'New meeting type' });
  await typeDialog.getByRole('textbox', { name: 'Name', exact: true }).fill(typeTitle);
  await typeDialog.getByRole('textbox', { name: 'Link name', exact: true }).fill('intro');
  if (approveFirst) await typeDialog.getByRole('switch', { name: 'Approve each booking first' }).check();
  await typeDialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(typeDialog).toBeHidden();
  await expect(page.getByText(`/book/${slug}/intro`)).toBeVisible();
  return { pageId: pageId!, link: `${new URL(baseURL).origin}/book/${slug}/intro` };
}

test('a guest requests a time on a meeting type ana approves first, and ana approves it', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const typeTitle = `Approve ${stamp}`;
  const guest = { name: `Requester ${stamp}`, email: `requester-${stamp}@example.com` };
  let pageId: string | null = null;

  await signIn(page, 'ana', '/booking');
  await expect(page.getByRole('heading', { level: 1, name: 'Booking' })).toBeVisible({ timeout: 20_000 });
  try {
    const made = await makePage(page, stamp, typeTitle, true);
    pageId = made.pageId;
    await expect(page.getByText('You approve')).toBeVisible();
    await bookAsGuest(browser, made.link, guest, true);

    await page.goto('/booking?view=bookings');
    const row = page.getByRole('link', { name: new RegExp(guest.name) });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row.getByText('Needs your approval')).toBeVisible();
    await row.click();
    await expect(page.getByText(`${guest.name} asked for this time.`, { exact: false })).toBeVisible();
    await expectAccessible(page, 'booking: a request');
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText(`Approved. We've sent ${guest.name} the invite.`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Cancel booking', exact: true })).toBeVisible();
  } finally {
    if (pageId) await cleanUp(page, pageId);
  }
});

test('a booking link to nothing is a plain 404 page with no script', async ({ request }) => {
  const response = await request.get(`/book/e2e-nobody-${Date.now()}`);
  expect(response.status()).toBe(404);
  const body = await response.text();
  expect(body).toContain('data-view="missing"');
  expect(body).toContain('This booking link doesn&#x27;t work');
  expect(body).not.toContain('<script');
});

test('a signed-out guest books a time on a page ana made, and ana cancels it', async ({ page, context, browser }) => {
  // Axe checks each guest step; the shared kit server can be slow.
  test.setTimeout(120_000);
  const stamp = Date.now();
  const slug = `e2e-${stamp}`;
  const typeTitle = `Intro ${stamp}`;
  const guest = { name: `Guest ${stamp}`, email: `guest-${stamp}@example.com` };
  let pageId: string | null = null;

  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(baseURL).origin });
  await signIn(page, 'ana', '/booking');
  await expect(page.getByRole('heading', { level: 1, name: 'Booking' })).toBeVisible({ timeout: 20_000 });

  try {
    // 1. A booking page…
    await page.getByRole('button', { name: 'New page', exact: true }).first().click();
    const pageDialog = page.getByRole('dialog', { name: 'New booking page' });
    await pageDialog.getByRole('textbox', { name: 'Name', exact: true }).fill(`E2E ${stamp}`);
    await pageDialog.getByRole('textbox', { name: 'Address', exact: true }).fill(slug);
    await pageDialog.getByRole('button', { name: 'Create page', exact: true }).click();
    await expect(page).toHaveURL(/\/booking\?page=/);
    pageId = new URL(page.url()).searchParams.get('page');
    expect(pageId).toBeTruthy();

    // …with a meeting type (30 minutes, a video call, the page's usual hours).
    await page.getByRole('button', { name: 'New meeting type', exact: true }).first().click();
    const typeDialog = page.getByRole('dialog', { name: 'New meeting type' });
    await typeDialog.getByRole('textbox', { name: 'Name', exact: true }).fill(typeTitle);
    await typeDialog.getByRole('textbox', { name: 'Link name', exact: true }).fill('intro');
    await typeDialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(typeDialog).toBeHidden();
    await expect(page.getByText(`/book/${slug}/intro`)).toBeVisible();

    // 2. Its link, copied the way a person shares it.
    await page.getByRole('button', { name: `Copy the link to ${typeTitle}` }).click();
    await expect(page.getByText('Link copied.')).toBeVisible();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toBe(`${new URL(baseURL).origin}/book/${slug}/intro`);

    // 3. A guest who never signed in books the first free time.
    await bookAsGuest(browser, link, guest);

    // 4. Ana sees it among her bookings and cancels it, with a reason.
    await page.goto('/booking?view=bookings');
    const row = page.getByRole('link', { name: new RegExp(guest.name) });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.click();
    await expect(page.getByRole('heading', { name: `${typeTitle} with ${guest.name}` })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel booking', exact: true }).click();
    const cancelDialog = page.getByRole('dialog', { name: `Cancel the booking with ${guest.name}?` });
    await cancelDialog.getByRole('textbox', { name: 'Reason (optional)', exact: true }).fill('E2E clean-up');
    await cancelDialog.getByRole('button', { name: 'Cancel booking', exact: true }).click();
    await expect(page.getByText(`Cancelled. We've told ${guest.name}.`)).toBeVisible();
    await expect(page.getByText('You cancelled. Reason: E2E clean-up')).toBeVisible();
  } finally {
    if (pageId) await cleanUp(page, pageId);
  }
});
