// Meet in the rebuilt web app, against this checkout's staging kit, as ana with
// the new Meet switched on. Staging runs no LiveKit, so Join stops at the
// server's 503 ("LiveKit not configured") and the page must say calls aren't
// set up.
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect as playwrightExpect, test } from '@playwright/test';
import { signIn, signInRequest, xsrfToken } from '../staging/auth';

// The server is shared with production: a save can take seconds to come back,
// so every check here waits up to 15 s (the default is 5 s).
const expect = playwrightExpect.configure({ timeout: 15_000 });

const NOT_SET_UP = "Calls aren't set up on this server";

/** As adam (an admin), give ana the new Meet; skip when this checkout's web build has no Meet section. */
async function newMeetForAna(request: APIRequestContext): Promise<void> {
  await signInRequest(request, 'adam');
  const response = await request.put('/api/ui-next/meet/people/ana', {
    data: { mode: 1 },
    headers: { 'X-XSRFToken': await xsrfToken(request) },
  });
  test.skip(response.status() === 404, "Meet isn't in this checkout's web build (npm run web:build)");
  expect(response.ok(), `turning the new Meet on for ana: HTTP ${response.status()}`).toBe(true);
}

/** The open dialog titled `name`. */
function dialogTitled(page: Page, name: string): Locator {
  return page.getByRole('dialog').filter({ has: page.getByRole('heading', { name, exact: true }) });
}

function joinRefusal(page: Page): Locator {
  return page.getByRole('alert').filter({ hasText: NOT_SET_UP });
}

/** The meeting this test made, deleted afterwards if the test stopped halfway. */
let made: string | null = null;

test.afterEach(async ({ page }) => {
  if (!made) return;
  const id = made;
  made = null;
  await page.request.delete(`/api/meet/${encodeURIComponent(id)}/remove`, { headers: { 'X-XSRFToken': await xsrfToken(page.context()) } });
});

test('a meeting from start to delete: hub, link, join refusal, edit, end', async ({ page, context, request }) => {
  await newMeetForAna(request);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const title = `E2E sync ${Date.now().toString(36)}`;
  const renamed = `${title} moved`;
  let link = '';

  await test.step('the hub', async () => {
    await signIn(page, 'ana', '/meet');
    await expect(page.getByRole('heading', { level: 1, name: 'Meet' })).toBeVisible();
  });

  await test.step('create', async () => {
    await page.getByRole('button', { name: 'New meeting' }).first().click();
    const dialog = dialogTitled(page, 'New meeting');
    await expect(dialog.getByText('The join link stays live for 48 hours.')).toBeVisible();
    await dialog.getByLabel(/^Title/).fill(title);
    await expect(dialog.getByLabel('Short name')).toHaveValue(/^e2e-sync-/);
    await dialog.getByRole('button', { name: 'Create meeting' }).click();
    await expect(page).toHaveURL(/\/meet\?id=./);
    made = new URL(page.url()).searchParams.get('id');
    await expect(page.getByRole('heading', { level: 2, name: title })).toBeVisible();
    await expect(page.getByText(`“${title}” is ready`)).toBeVisible();
  });

  await test.step('copy link', async () => {
    link = await page.getByLabel('Join link').inputValue();
    expect(link).toMatch(/\/meet\/e2e-sync-[a-z0-9-]+$/);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByText('Link copied')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  });

  await test.step('Join in the hub explains the 503', async () => {
    await page.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(joinRefusal(page)).toBeVisible();
  });

  await test.step('the join link /meet/<name>, and back to /meet?id=', async () => {
    await page.goto(new URL(link).pathname);
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to Meet' })).toHaveAttribute('href', '/meet');
    await page.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(joinRefusal(page)).toBeVisible();
    await page.getByRole('link', { name: 'Meeting details' }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/meet' && url.searchParams.get('id') === made);
    // The same link opened fresh.
    await page.reload();
    await expect(page.getByRole('heading', { level: 2, name: title })).toBeVisible();
  });

  await test.step('edit keeps the link', async () => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const dialog = dialogTitled(page, 'Edit meeting');
    await dialog.getByLabel(/^Title/).fill(renamed);
    await dialog.getByRole('button', { name: 'Save meeting' }).click();
    await expect(page.getByText('Meeting saved')).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: renamed })).toBeVisible();
    await expect(page.getByLabel('Join link')).toHaveValue(link);
  });

  await test.step('end', async () => {
    await page.getByRole('button', { name: 'End meeting' }).click();
    await dialogTitled(page, `End “${renamed}”?`).getByRole('button', { name: 'End meeting' }).click();
    await expect(page.getByText(`“${renamed}” ended`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Join', exact: true })).toHaveCount(0);
  });

  await test.step('delete', async () => {
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await dialogTitled(page, `Delete “${renamed}”?`).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText(`“${renamed}” deleted`)).toBeVisible();
    await expect(page).toHaveURL((url) => url.pathname === '/meet' && !url.searchParams.has('id'));
    made = null;
    await expect(page.getByRole('link', { name: renamed })).toHaveCount(0);
  });
});
