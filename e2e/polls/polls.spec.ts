// Polls end to end on the staging kit: ana asks a question in /polls; ben, on a
// second device, votes and takes the vote back; ana's screen follows both without
// reloading; ana deletes the poll and ben's copy says it is gone. The question is
// unique per run, and the poll is deleted afterwards.
import { expect as baseExpect, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { expectAccessible } from '../calendar/a11y';
import { switchOn } from '../calendar/switch-on';
import { otherDevice, runName, tls, tryCall } from '../lists/support';

if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// The kit shares the server with production: page loads can take seconds, so
// waits are long and each test has three minutes.
const expect = baseExpect.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['polls']));

test('ana makes a poll, ben votes, and ana sees the vote', async ({ page, browser }, info) => {
  const question = `Tea or coffee? ${runName(info)}`;
  await signIn(page, 'ana', '/polls');
  await expect(page.getByRole('heading', { level: 1, name: 'Polls' })).toBeVisible();
  const ben = await otherDevice(browser, info);
  let pollId = '';
  try {
    await page.getByRole('button', { name: 'New poll' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New poll' });
    await dialog.getByLabel(/^Question/).fill(question);
    await dialog.getByRole('textbox', { name: 'Option 1' }).fill('Tea');
    await dialog.getByRole('textbox', { name: 'Option 2' }).fill('Coffee');
    await dialog.getByRole('button', { name: 'Create poll' }).click();
    await expect(page).toHaveURL(/\/polls\?id=/);
    pollId = new URL(page.url()).searchParams.get('id') ?? '';
    await expect(page.getByRole('heading', { level: 2, name: question })).toBeVisible();
    // The poll itself, not its row in the rail (which says the same).
    const view = page.getByRole('article', { name: question });
    await expect(view.getByText('No votes yet')).toBeVisible();
    await expectAccessible(page, 'a new poll');

    const benPage = await ben.newPage();
    await signIn(benPage, 'ben', `/polls?id=${encodeURIComponent(pollId)}`);
    await expect(benPage.getByRole('heading', { level: 2, name: question })).toBeVisible();
    await benPage.getByRole('button', { name: /^Coffee/ }).click();
    await expect(benPage.getByRole('button', { name: /^Coffee: 1 vote, 100%/ })).toHaveAttribute('aria-pressed', 'true');

    // ana's screen follows without reloading.
    await expect(page.getByRole('button', { name: /^Coffee: 1 vote, 100%/ })).toBeVisible();
    await expect(view.getByText('1 person voted')).toBeVisible();

    await benPage.getByRole('button', { name: 'Take back my vote' }).click();
    await expect(view.getByText('No votes yet')).toBeVisible();

    await page.getByRole('button', { name: 'More for this poll' }).click();
    await page.getByRole('menuitem', { name: 'Delete poll' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('heading', { level: 2, name: question })).toHaveCount(0);
    pollId = '';
    await expect(benPage.getByText('This poll is gone')).toBeVisible();
  } finally {
    if (pollId) await tryCall(page, 'POST', '/api/next/polls/set', { type: 'Poll', account: 'me', destroy: [pollId] });
    await ben.close();
  }
});
