// The GitLab page in the rebuilt web app, against this checkout's staging kit,
// as adam (an admin) with the new GitLab page switched on. Staging talks to no
// GitLab, so this stays on what needs none: the deep link Files uses, the
// "link this folder" and "add a token" states, the link form's checks, saving
// a link, a folder inside following it, removing it, and the phone layout.
//
// It skips when GitLab is off for adam: the kit's production-like flags keep
// gitlab_integration off, and a spec must not turn flags on (see the note in
// e2e/contracts). Seed with AIRD_STAGING_FLAGS=gitlab_integration=1 to run it.
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect as playwrightExpect, test } from '@playwright/test';
import { signIn, signInRequest, xsrfToken } from '../staging/auth';

// The server is shared with production: a save can take seconds to come back,
// so every check here waits up to 15 s (the default is 5 s).
const expect = playwrightExpect.configure({ timeout: 15_000 });

const JSON_ONLY = { Accept: 'application/json' };
// An address that never resolves, in case adam has a token: nothing here should reach a GitLab.
const HOST = 'https://gitlab.invalid';
const UNLINKED = "This folder isn't linked to GitLab.";
const NO_TOKEN = 'No GitLab token: tickets, CI, merge requests and the board need one.';

/** The folder this test made, removed with its link afterwards. */
let made: string | null = null;
/** Whether adam's switch was set here, to put back afterwards. */
let switched = false;

/** Skip unless GitLab is on for adam; then give him the new GitLab page. */
async function newGitlabForAdam(request: APIRequestContext): Promise<void> {
  await signInRequest(request, 'adam');
  const me = await request.get('/api/me', { headers: JSON_ONLY });
  expect(me.ok(), `GET /api/me: HTTP ${me.status()}`).toBe(true);
  const plugins = ((await me.json()) as { plugins?: Record<string, boolean> }).plugins ?? {};
  test.skip(plugins['gitlab'] !== true, 'GitLab is off for adam here (seed the kit with AIRD_STAGING_FLAGS=gitlab_integration=1)');
  const response = await request.put('/api/ui-next/gitlab/people/adam', { data: { mode: 1 }, headers: { 'X-XSRFToken': await xsrfToken(request) } });
  test.skip(response.status() === 404, "GitLab isn't in this checkout's web build (npm run web:build)");
  expect(response.ok(), `turning the new GitLab page on for adam: HTTP ${response.status()}`).toBe(true);
  switched = true;
}

async function makeFolder(request: APIRequestContext, parent: string, name: string): Promise<void> {
  const response = await request.post('/mkdir', { form: { parent, name }, headers: { ...JSON_ONLY, 'X-XSRFToken': await xsrfToken(request) } });
  expect(response.ok(), `making ${parent}/${name}: HTTP ${response.status()}`).toBe(true);
}

async function tokenConfigured(request: APIRequestContext, path: string): Promise<boolean> {
  const response = await request.get(`/api/gitlab/status?path=${encodeURIComponent(path)}`, { headers: JSON_ONLY });
  expect(response.ok(), `GET /api/gitlab/status: HTTP ${response.status()}`).toBe(true);
  return ((await response.json()) as { token_configured?: boolean }).token_configured === true;
}

/** The open dialog titled `name`. */
function dialogTitled(page: Page, name: string): Locator {
  return page.getByRole('dialog', { name, exact: true });
}

function gitlabUrl(path: string): string {
  return `/gitlab?path=${encodeURIComponent(path).replaceAll('%20', '+')}`;
}

test.afterEach(async ({ request }) => {
  if (!made && !switched) return;
  const headers = { ...JSON_ONLY, 'X-XSRFToken': await xsrfToken(request) };
  if (made) {
    const folder = made;
    made = null;
    await request.delete(`/api/gitlab/bindings?path=${encodeURIComponent(folder)}`, { headers });
    await request.post('/delete', { form: { path: folder, recursive: '1' }, headers });
  }
  if (switched) {
    switched = false;
    await request.put('/api/ui-next/gitlab/people/adam', { data: { mode: null }, headers });
  }
});

test('a folder from unlinked to linked and back: deep link, link form, inherited link, remove', async ({ page, request }) => {
  await newGitlabForAdam(request);
  const folder = `E2E GitLab ${Date.now().toString(36)}`;
  const inside = `${folder}/app`;
  await makeFolder(request, '', folder);
  made = folder;
  await makeFolder(request, folder, 'app');
  const hasToken = await tokenConfigured(request, folder);

  await test.step('the deep link Files uses opens the folder, unlinked', async () => {
    await signIn(page, 'adam', `/gitlab?path=${encodeURIComponent(folder)}`);
    await expect(page.getByRole('heading', { level: 1, name: 'GitLab' })).toBeVisible();
    const crumbs = page.getByRole('navigation', { name: 'Folder' });
    await expect(crumbs.getByText(folder, { exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText(UNLINKED)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Link to GitLab' }).first()).toBeVisible();
    if (!hasToken) {
      // Without a token the overview asks for nothing from GitLab: it explains what linking gives.
      await expect(page.getByText('Link this folder to GitLab')).toBeVisible();
      await expect(page.getByText('Tickets that mention a file show next to it.')).toBeVisible();
    }
  });

  await test.step('the link form checks what it is given', async () => {
    await page.getByRole('button', { name: 'Link to GitLab' }).first().click();
    const dialog = dialogTitled(page, `Link ${folder} to GitLab`);
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('GitLab address').fill('http://gitlab.example.org');
    await dialog.getByLabel('Board number').fill('0');
    await dialog.getByRole('button', { name: 'Save link' }).click();
    await expect(dialog.getByText('Use an https:// address: your GitLab token is sent there.')).toBeVisible();
    await expect(dialog.getByText('Enter the code project, such as group/app.')).toBeVisible();
    await expect(dialog.getByText('Board numbers go from 1 to 10,000,000.')).toBeVisible();
    await dialog.getByLabel('Board number').fill('2.5');
    await dialog.getByRole('button', { name: 'Save link' }).click();
    await expect(dialog.getByText("Enter the board's number, such as 12.")).toBeVisible();
  });

  await test.step('saving the link', async () => {
    const dialog = dialogTitled(page, `Link ${folder} to GitLab`);
    await dialog.getByLabel('GitLab address').fill(HOST);
    await dialog.getByLabel(/^Code project/).fill(`${HOST}/team/app/-/tree/main`);
    await dialog.getByLabel('Board number').fill('3');
    await dialog.getByRole('button', { name: 'Save link' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(`${folder} is linked to GitLab`)).toBeVisible();
    await expect(page.getByRole('link', { name: 'team/app', exact: true })).toHaveAttribute('href', `${HOST}/team/app`);
    await expect(page.getByText(UNLINKED)).toBeHidden();
    const saved = await request.get(`/api/gitlab/status?path=${encodeURIComponent(folder)}`, { headers: JSON_ONLY });
    expect(((await saved.json()) as { binding?: Record<string, unknown> }).binding).toMatchObject({
      gitlab_host: HOST,
      code_project: 'team/app',
      issues_project: 'team/app',
      board_iid: 3,
    });
  });

  await test.step('without a token, the page asks for one', async (step) => {
    // Only this step: test.skip here would end the whole test.
    step.skip(hasToken, 'adam has a GitLab token on this kit');
    await expect(page.getByText(NO_TOKEN)).toBeVisible();
    await page.getByRole('button', { name: 'Add GitLab token' }).first().click();
    const dialog = dialogTitled(page, 'Your GitLab token');
    await expect(dialog.getByRole('link', { name: /Make a token on gitlab\.invalid/ })).toHaveAttribute(
      'href',
      `${HOST}/-/user_settings/personal_access_tokens?name=Aird&scopes=api`,
    );
    await dialog.getByRole('button', { name: 'Save token' }).click();
    await expect(dialog.getByText('Paste your token.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
  });

  await test.step('a folder inside follows the link, and says where it is set', async () => {
    await page.goto(gitlabUrl(inside));
    await expect(page.getByRole('link', { name: `linked on ${folder}` })).toBeVisible();
    await page.getByRole('button', { name: 'Link settings' }).click();
    const dialog = dialogTitled(page, `Link ${inside} to GitLab`);
    await expect(dialog.getByText(`This folder follows the link set on ${folder}.`, { exact: false })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove link' })).toHaveCount(0);
    await dialog.getByRole('button', { name: `Edit the link on ${folder} instead` }).click();
    await expect(page).toHaveURL(new RegExp(`/gitlab\\?path=${encodeURIComponent(folder).replaceAll('%20', '\\+')}$`));
  });

  await test.step('removing the link, after asking', async () => {
    await page.getByRole('button', { name: 'Link settings' }).click();
    const dialog = dialogTitled(page, `GitLab link of ${folder}`);
    await dialog.getByRole('button', { name: 'Remove link' }).click();
    const confirm = dialogTitled(page, `Remove the GitLab link from ${folder}?`);
    await confirm.getByRole('button', { name: 'Remove link' }).click();
    await expect(page.getByText(`Removed the GitLab link from ${folder}`)).toBeVisible();
    await expect(page.getByText(UNLINKED)).toBeVisible();
  });

  await test.step('on a phone: no sideways scrolling', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${gitlabUrl(folder)}&tab=files`);
    await expect(page.getByRole('link', { name: 'Open folder app', exact: true })).toBeVisible();
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways, 'page wider than the phone').toBeLessThanOrEqual(0);
  });
});
