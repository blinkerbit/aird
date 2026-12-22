// The /r/ link page on the staging kit (flag "references" on): a list
// reference nobody made opens the app's page, which says only its owner can
// open it and offers Ask for access (unknown and not-yours look the same on
// purpose), never an error page.
import { expect as baseExpect, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { tls } from '../lists/support';

if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const expect = baseExpect.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 120_000 });

test('a list reference nobody made says only its owner can open it', async ({ page }) => {
  await signIn(page, 'ana', '/r/list/no-such-list-0000');
  await expect(page.getByRole('heading', { level: 1, name: 'Reference' })).toBeVisible();
  await expect(page.getByText('Only its owner can open this.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask for access' })).toBeVisible();
});
