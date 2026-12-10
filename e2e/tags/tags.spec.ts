// Tags end to end on the staging kit: ana makes a tag in /tags with a colour and
// shares it with ben; she puts it on a file of hers (through the links API Files
// uses), sees it on the tag's page, and takes it off and back with Undo; ben, on a
// second device, opens the old /tagged/<name> link and finds the tag and ana's file.
// ana then deletes the tag. Names are unique per run; the tag and the folder are
// deleted afterwards.
import { expect as baseExpect, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { expectAccessible } from '../calendar/a11y';
import { switchOn } from '../calendar/switch-on';
import { call, makeFolder, otherDevice, removeFolder, runName, tls, tryCall } from '../lists/support';

if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// The kit shares the server with production: page loads can take seconds, so
// waits are long and each test has three minutes.
const expect = baseExpect.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['tags']));

test('ana makes a tag, shares it with ben, and ben finds it shared with him', async ({ page, browser }, info) => {
  const run = runName(info);
  const name = `trip ${run}`;
  const folder = `tags-e2e-${run}`;
  const file = 'itinerary.txt';
  await signIn(page, 'ana', '/files/');
  await makeFolder(page, folder, { [file]: 'Day 1: the coast\n' });
  const ben = await otherDevice(browser, info);
  let tagId = '';
  try {
    await page.goto('/tags');
    await expect(page.getByRole('heading', { level: 1, name: 'Tags' })).toBeVisible();
    await page.getByRole('button', { name: 'New tag' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New tag' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
    await dialog.getByRole('button', { name: 'Green' }).click();
    const people = dialog.getByRole('combobox', { name: 'People' });
    await people.fill('ben');
    await expect(page.getByRole('option').first()).toBeVisible();
    await people.press('Enter');
    await dialog.getByRole('button', { name: 'Make tag' }).click();
    await expect(page.getByText(`Made the tag “${name}”.`)).toBeVisible();
    await expect(page).toHaveURL(/\/tags\?tag=\d+/);
    tagId = new URL(page.url()).searchParams.get('tag') ?? '';
    await expect(page.getByText('Nothing has this tag yet')).toBeVisible();

    const path = `${folder}/${file}`;
    await call(page, 'POST', `/api/user-tags/${tagId}/links`, { kind: 'file', resource_key: path });
    await page.reload();
    const row = page.getByRole('link', { name: file });
    await expect(row).toHaveAttribute('href', `/files/${encodeURIComponent(folder)}/${file}`);
    await expectAccessible(page, 'a tag and what it is on');

    await page.getByRole('button', { name: `Remove the tag from ${file}` }).click();
    await expect(page.getByText(`Removed the tag from ${file}.`)).toBeVisible();
    await expect(row).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(row).toBeVisible();

    // ben follows an old link with the tag's name.
    const benPage = await ben.newPage();
    await signIn(benPage, 'ben', `/tagged/${encodeURIComponent(name)}`);
    await expect(benPage).toHaveURL(new RegExp(`/tags\\?tag=${tagId}$`));
    await expect(benPage.getByText(/Shared with you by ana/)).toBeVisible();
    await expect(benPage.getByRole('link', { name: file })).toHaveAttribute('href', `/files/@ana/${encodeURIComponent(folder)}/${file}`);
    await expect(benPage.getByRole('button', { name: `Remove the tag from ${file}` })).toHaveCount(0);

    await page.getByRole('button', { name: 'More for this tag' }).click();
    await page.getByRole('menuitem', { name: 'Delete tag' }).click();
    await page.getByRole('button', { name: 'Delete tag', exact: true }).click();
    await expect(page.getByText(`Deleted the tag “${name}”.`)).toBeVisible();
    tagId = '';
  } finally {
    if (tagId) await tryCall(page, 'DELETE', `/api/next/tags/${tagId}`);
    await removeFolder(page, folder);
    await ben.close();
  }
});
