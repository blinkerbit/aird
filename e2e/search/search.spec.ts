// Search end to end on the staging kit: a folder of ana's holds a file with a word
// made for this run. She searches inside the folder's files from /search?path=,
// sees the line with the word marked, then finds the file by name, opens it, and
// comes back to the same results. The folder is deleted afterwards.
import { expect as baseExpect, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { expectAccessible } from '../calendar/a11y';
import { switchOn } from '../calendar/switch-on';
import { makeFolder, removeFolder, runName, tls } from '../lists/support';

if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// The kit shares the server with production: page loads can take seconds, so
// waits are long and each test has three minutes.
const expect = baseExpect.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['search']));

test('ana finds text inside a file and finds the file by name', async ({ page }, info) => {
  const run = runName(info);
  const word = `zebra${run}`;
  const folder = `search-e2e-${run}`;
  const file = 'field notes.txt';
  await signIn(page, 'ana', '/files/');
  await makeFolder(page, folder, { [file]: `First line\nA ${word} crossed the road.\n`, 'other.txt': 'Nothing here\n' });
  try {
    await page.goto(`/search?path=${encodeURIComponent(folder)}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Search' })).toBeVisible();
    await expect(page.getByText(`In ${folder}`)).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Which files' })).toHaveValue(`${folder}/**/*`);
    const text = page.getByRole('searchbox', { name: 'Text to find' });
    await text.fill(word);
    await text.press('Enter');

    await expect(page.getByText('1 match in 1 file.')).toBeVisible({ timeout: 30_000 });
    const results = page.getByRole('region', { name: 'Results' });
    await expect(results.getByRole('link', { name: file })).toHaveAttribute('href', `/files/${encodeURIComponent(folder)}/${encodeURIComponent(file)}`);
    await expect(results.locator('mark')).toHaveText([word]);
    await expect(results.getByLabel('Line 2')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/search\\?q=${word}&path=`));
    await expectAccessible(page, 'search results');

    await page.getByRole('button', { name: 'File names' }).click();
    const name = page.getByRole('searchbox', { name: 'File name' });
    await name.fill('field');
    await name.press('Enter');
    await expect(page.getByText('1 match in 1 file.')).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL(/mode=filename/);
    const hit = results.getByRole('link', { name: file });
    await hit.click();
    await expect(page).toHaveURL(new RegExp(`/files/${encodeURIComponent(folder)}/`));
    await page.goBack();
    await expect(results.getByRole('link', { name: file })).toBeVisible({ timeout: 30_000 });
  } finally {
    await removeFolder(page, folder);
  }
});
