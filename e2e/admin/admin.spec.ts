// Admin end to end on the staging kit, as adam: he adds a person from the old
// /admin/users/create address, sees the mailbox Aird made for them, edits and
// deletes them; he handles a suggestion and tries an email invite (the kit has
// no Authentik directory, so nothing is sent and the page says why); and he
// opens a plugin from the old /admin/plugins?p=<id> link. People the spec adds
// are deleted at the end, so it can run again.
import { expect, type Page, test } from '@playwright/test';
import { signIn, signInRequest, xsrfToken } from '../staging/auth';
import { kitInfo, stagingBaseURL } from '../staging/kit';
import { switchOn } from '../calendar/switch-on';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['admin']));

async function writeHeaders(page: Page): Promise<Record<string, string>> {
  return { 'X-XSRFToken': await xsrfToken(page.context()), 'Content-Type': 'application/json', Accept: 'application/json' };
}

/** Delete *username* through the API if the page didn't (a failed run must not leave them behind). */
async function removeIfLeft(page: Page, username: string): Promise<void> {
  const list = await page.request.get('/api/admin/users', { headers: { Accept: 'application/json' } });
  if (!list.ok()) return;
  const { users } = (await list.json()) as { users: { id: number; username: string }[] };
  const left = users.find((user) => user.username === username);
  if (left) await page.request.delete(`/api/admin/users/${left.id}`, { headers: await writeHeaders(page) });
}

test('adam adds a person, sees their mailbox, edits them and deletes them', async ({ page }) => {
  test.setTimeout(120_000);
  const username = `e2e-${test.info().project.name}-${Date.now() % 1_000_000}`;
  const domain = kitInfo().users.adam.address.split('@')[1] ?? '';
  await signIn(page, 'adam', '/admin/users/create');
  try {
    const add = page.getByRole('dialog', { name: 'Add a person' });
    await expect(add).toBeVisible({ timeout: 20_000 });
    await add.getByLabel(/^Username/).fill(username);
    await add.getByLabel(/^Password/).fill('Kit-e2e-Pass-2468!');
    await add.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText(`${username} was added.`)).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/admin\/users$/);
    await expect(add).toBeHidden();

    // Only Aird makes mailboxes: the new person's came with their account.
    await expect(page.getByText(/Only Aird creates mailboxes/)).toBeVisible();
    const row = page.locator('li.admin-person', { hasText: `@${username}` });
    await expect(row.getByText(`${username}@${domain}`)).toBeVisible({ timeout: 20_000 });
    // Passwords on the kit belong to the Aird account (Authentik): nothing to reset here.
    await expect(row.getByRole('button', { name: 'Reset password' })).toHaveCount(0);

    await row.getByRole('button', { name: 'Edit' }).click();
    await expect(page).toHaveURL(/\/admin\/users\/edit\/\d+$/);
    const edit = page.getByRole('dialog', { name: `Edit ${username}` });
    await expect(edit.getByText(`Mailbox: ${username}@${domain}`, { exact: false })).toBeVisible({ timeout: 20_000 });
    await edit.getByLabel('Display name').fill('E2E Person');
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText(`${username} was saved.`)).toBeVisible({ timeout: 20_000 });
    await expect(row.getByText('E2E Person')).toBeVisible();

    await row.getByRole('button', { name: 'Delete' }).click();
    const ask = page.getByRole('dialog', { name: `Delete ${username}?` });
    await expect(ask.getByText(`${username}@${domain}`, { exact: false })).toBeVisible();
    await ask.getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText(`${username} was deleted.`)).toBeVisible({ timeout: 20_000 });
    await expect(row).toHaveCount(0);
  } finally {
    await removeIfLeft(page, username);
  }
});

test('adam turns down a suggestion, and an email invite says why it cannot go out here', async ({ page, playwright }) => {
  test.setTimeout(90_000);
  const stamp = `${test.info().project.name}-${Date.now() % 1_000_000}`;
  const suggested = `e2e-suggested-${stamp}@example.org`;

  // ana suggests someone (Profile's "Invite someone"), the way people ask an admin.
  const ana = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: tls });
  try {
    await signInRequest(ana, 'ana');
    const nominated = await ana.post('/api/account/nominations', {
      headers: { 'X-XSRFToken': await xsrfToken(ana), 'Content-Type': 'application/json', Accept: 'application/json' },
      data: { email: suggested },
    });
    expect(nominated.status(), 'ana suggests someone').toBe(201);
  } finally {
    await ana.dispose();
  }

  await signIn(page, 'adam', '/admin/invites');
  const waiting = page.locator('li.admin-invite', { hasText: suggested });
  await expect(waiting).toBeVisible({ timeout: 20_000 });
  await expect(waiting.getByText('Waiting', { exact: true })).toBeVisible();
  // The kit has no Authentik directory: approving would send email, so it's refused and stays waiting.
  await expect(page.getByText(/Inviting by email needs the Authentik settings/)).toBeVisible();
  await waiting.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText(/Inviting by email is off/).first()).toBeVisible({ timeout: 20_000 });
  await waiting.getByRole('button', { name: 'Turn down' }).click();
  await expect(page.getByText(`${suggested} was turned down.`)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('li.admin-invite', { hasText: suggested }).getByText('Turned down')).toBeVisible();

  // An invite of adam's own: refused the same way, said under the form.
  await page.getByRole('textbox', { name: 'Email address' }).fill(`e2e-invited-${stamp}@example.org`);
  await page.getByRole('button', { name: 'Send invite' }).click();
  // Said under the form (the approve refusal's toast may still be up too).
  await expect(page.locator('.admin-outcome[role="alert"]').filter({ hasText: /Inviting by email is off/ })).toBeVisible({ timeout: 20_000 });
});

test('the plugins page opens a plugin from the old ?p= link and saves who may use it', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, 'adam', '/admin/plugins');
  // By address: the app's nav has a link of the same name when that plugin is on.
  const pluginLink = (id: string) => page.locator(`a[href="/admin/plugins?p=${id}"]`);
  const gitlab = pluginLink('gitlab');
  await expect(gitlab).toBeVisible({ timeout: 20_000 });
  await expect(gitlab).toHaveAttribute('href', '/admin/plugins?p=gitlab');
  await gitlab.click();
  await expect(page).toHaveURL(/\/admin\/plugins\?p=gitlab$/);
  await expect(page.getByRole('region', { name: 'GitLab settings' })).toBeVisible();

  // The old deep link, typed or bookmarked.
  await page.goto('/admin/plugins?p=polls');
  const polls = page.getByRole('region', { name: 'Polls' });
  await expect(polls).toBeVisible({ timeout: 20_000 });
  const who = polls.getByRole('group', { name: 'Who may use it' });
  await expect(who).toBeVisible();
  // Save what is already chosen: the round trip works and nothing changes on the kit.
  await polls.getByRole('button', { name: 'Save' }).click();
  await expect(polls.getByText('Saved.')).toBeVisible({ timeout: 20_000 });

  await page.getByRole('button', { name: 'All plugins' }).click();
  await expect(page).toHaveURL(/\/admin\/plugins$/);
  await expect(pluginLink('polls')).toBeVisible();
  await expect(pluginLink('polls')).toContainText('Polls');
});

/**
 * Opens /ws/policy-decisions from *page* (the Decisions tab's live feed) and says
 * what happened: "open" when it is still open a moment later, "closed <code>" when
 * the server ended it.
 */
function decisionFeed(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/policy-decisions`);
        const done = (outcome: string) => {
          clearTimeout(timer);
          resolve(outcome);
          socket.close();
        };
        const timer = setTimeout(() => done('no answer'), 15_000);
        socket.onopen = () => setTimeout(() => done('open'), 1500);
        socket.onclose = (event) => done(`closed ${event.code}`);
      }),
  );
}

test('/admin keeps working and is only for admins', async ({ page, browser }) => {
  test.setTimeout(60_000);
  await signIn(page, 'adam', '/admin');
  await expect(page.getByRole('link', { name: 'Users' }).first()).toBeVisible({ timeout: 20_000 });

  const context = await browser.newContext();
  try {
    const ana = await context.newPage();
    await signIn(ana, 'ana', '/admin/users');
    await expect(ana.getByText('Only for admins')).toBeVisible({ timeout: 20_000 });
    await expect(ana.getByText(kitInfo().users.cleo.address)).toHaveCount(0);
    // The live decisions feed the same way: refused with 1008, which the app's
    // sockets take as final, so they don't keep knocking.
    expect(await decisionFeed(ana)).toBe('closed 1008');
  } finally {
    await context.close();
  }
  // Through the edge, the feed stays open for adam.
  expect(await decisionFeed(page)).toBe('open');
});
