// Contacts end to end on the staging kit: ana opens her seeded contact Priya
// Nair, gives her a job title in the editor, saves, reloads and still sees it.
// Priya's titles are put back as they were afterwards, through the JMAP gateway.
import { expect, type Page, test } from '@playwright/test';
import { signIn, xsrfToken } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';
import { switchOn } from '../calendar/switch-on';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// Until the foundation fixes it: once /sw.js controls a tab, it re-fetches page
// loads with Sec-Fetch-Dest: empty, and the server answers new-UI-only URLs
// with 404 (reported to the foundation). Remove serviceWorkers: 'block' then.
test.use({ serviceWorkers: 'block' });

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts'];

type Invocation = [string, Record<string, unknown>, string];

async function jmap(page: Page, methodCalls: Invocation[]): Promise<Invocation[]> {
  const reply = await page.request.post('/api/mail/jmap', {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) },
    data: { using: USING, methodCalls },
  });
  expect(reply.ok(), `JMAP ${methodCalls.map(([name]) => name).join(', ')}`).toBe(true);
  return ((await reply.json()) as { methodResponses: Invocation[] }).methodResponses;
}

/** Priya's titles as the server has them now. */
async function titlesOf(page: Page, accountId: string, id: string): Promise<unknown> {
  const [get] = await jmap(page, [['ContactCard/get', { accountId, ids: [id], properties: ['titles'] }, 'g']]);
  const list = (get?.[1].list ?? []) as { titles?: unknown }[];
  return list[0]?.titles ?? null;
}

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['contacts']));

test('ana edits a contact, and the change is kept after a reload', async ({ page }) => {
  // The kit's server is shared and can be slow; the list alone took 13 s under load.
  test.setTimeout(90_000);
  const title = `Head of design ${Date.now()}`;
  await signIn(page, 'ana', '/contacts');
  const session = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
  expect(session.ok(), 'Contacts needs the JMAP gateway: AIRD_STAGING_FLAGS with next_shell, contacts and mail_gateway on').toBe(true);

  const list = page.getByRole('listbox', { name: 'Contacts' });
  await expect(list).toBeVisible({ timeout: 20_000 });
  await list.getByRole('option', { name: /Priya Nair/ }).click();

  const person = page.getByRole('article', { name: 'Priya Nair' });
  await expect(person.getByRole('heading', { level: 2, name: 'Priya Nair' })).toBeVisible();
  await expect(page).toHaveURL(/\/contacts\?account=[^&]+&card=[^&]+/u);
  const url = new URL(page.url());
  const accountId = url.searchParams.get('account') ?? '';
  const cardId = url.searchParams.get('card') ?? '';
  const before = await titlesOf(page, accountId, cardId);

  try {
    await person.getByRole('button', { name: 'Edit contact' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit Priya Nair' });
    await expect(editor).toBeVisible();
    await editor.getByRole('textbox', { name: 'Job title' }).fill(title);
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor).toBeHidden();
    // The job title shows in the card's details (and in the header's work line).
    await expect(person.getByText(title, { exact: true })).toBeVisible();

    // Saved on the server, not just shown: it is still there after a reload.
    await expect.poll(async () => JSON.stringify(await titlesOf(page, accountId, cardId)), { timeout: 15_000 }).toContain(title);
    await page.reload();
    const reloaded = page.getByRole('article', { name: 'Priya Nair' });
    await expect(reloaded.getByText(title, { exact: true })).toBeVisible({ timeout: 20_000 });
    // The rest of the card is as it was.
    await expect(reloaded.getByRole('button', { name: 'priya@client.example', exact: true })).toBeVisible();
    await expect(reloaded.getByText('Client Example Ltd').first()).toBeVisible();
  } finally {
    await jmap(page, [['ContactCard/set', { accountId, update: { [cardId]: { titles: before } } }, 's']]);
  }
  expect(await titlesOf(page, accountId, cardId)).toEqual(before);
});
