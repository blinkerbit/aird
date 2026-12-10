// Files end to end on the staging kit, as ana, on desktop and phone. Each test
// works in its own new folder (made through the old routes the Android app
// uses: /mkdir, /upload) and deletes it afterwards.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { switchOn } from '../calendar/switch-on';
import { signIn, xsrfToken } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
if (baseURL.startsWith('https:')) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

/** A one-page PDF with correct offsets. */
function tinyPdf(): Buffer {
  const content = 'BT /F1 18 Tf 20 100 Td (Aird) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  const rows = offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The old routes, as ana (the page's cookies). */
function server(page: Page) {
  const headers = async (more: Record<string, string> = {}) => ({ Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()), ...more });
  return {
    async mkdir(parent: string, name: string) {
      const reply = await page.request.post('/mkdir', { headers: await headers(), form: { parent, name } });
      expect(reply.ok(), `mkdir ${parent}/${name}: HTTP ${reply.status()}`).toBe(true);
    },
    async put(dir: string, name: string, body: string | Buffer) {
      const xsrf = await xsrfToken(page.context());
      const reply = await page.request.post(`/upload?_xsrf=${encodeURIComponent(xsrf)}`, {
        headers: { 'X-XSRFToken': xsrf, 'X-Upload-Dir': encodeURIComponent(dir), 'X-Upload-Filename': encodeURIComponent(name), 'Content-Type': 'application/octet-stream' },
        data: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
      });
      expect(reply.ok(), `upload ${dir}/${name}: HTTP ${reply.status()}`).toBe(true);
    },
    async raw(path: string): Promise<Buffer> {
      const reply = await page.request.get(`/files/${path.split('/').map(encodeURIComponent).join('/')}?mode=raw`);
      expect(reply.ok(), `read ${path}: HTTP ${reply.status()}`).toBe(true);
      return reply.body();
    },
    async names(folder: string): Promise<string[]> {
      const reply = await page.request.get(`/api/files/${folder.split('/').map(encodeURIComponent).join('/')}`, { headers: { Accept: 'application/json' } });
      if (!reply.ok()) return [];
      return ((await reply.json()) as { files: { name: string }[] }).files.map((file) => file.name);
    },
    async remove(path: string) {
      await page.request.post('/delete', { headers: await headers(), form: { path, recursive: '1' } });
    },
    /** Delete the signed-in person's tag of that name, if there is one. */
    async dropTag(name: string) {
      const reply = await page.request.get('/api/user-tags', { headers: await headers() });
      const tags = ((await reply.json()) as { tags?: { id: number; name: string }[] }).tags ?? [];
      for (const tag of tags.filter((each) => each.name === name)) {
        await page.request.delete(`/api/user-tags/${tag.id}`, { headers: await headers() });
      }
    },
  };
}

let folder = '';
/** A tag the test made, deleted afterwards. */
let madeTag = '';

async function open(page: Page, path = folder): Promise<Locator> {
  await page.goto(`/files/${path.split('/').map(encodeURIComponent).join('/')}/`);
  const list = page.getByRole('listbox', { name: `Contents of ${path.split('/').pop() ?? path}` });
  // An empty folder shows its empty state until something is in it.
  await expect(list.or(page.getByText('This folder is empty'))).toBeVisible({ timeout: 20_000 });
  return list;
}

const option = (list: Locator, name: string): Locator => list.getByRole('option', { name: new RegExp(`^${escape(name)}`) });

/** Tick a row unless it is ticked already (its checkbox is for pointers; keyboard people use Space on the list). */
async function tick(list: Locator, name: string): Promise<void> {
  const row = option(list, name);
  if ((await row.getAttribute('aria-selected')) === 'true') return;
  await row.locator('.kit-row-check').click();
  await expect(row).toHaveAttribute('aria-selected', 'true');
}

/** A selection action: a button in the selection bar, or in its More menu. */
async function selectionAction(page: Page, label: string): Promise<void> {
  const bar = page.getByRole('toolbar', { name: 'Selected items' });
  const direct = bar.getByRole('button', { name: label, exact: true });
  if (await direct.count()) {
    await direct.click();
    return;
  }
  await bar.getByRole('button', { name: 'More actions for the selection' }).click();
  await page.getByRole('menuitem', { name: label }).click();
}

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['files']));

test.beforeEach(async ({ page }, info) => {
  test.setTimeout(120_000);
  await signIn(page, 'ana', '/files/');
  folder = `e2e-files-${info.project.name}-${Date.now()}`;
  await server(page).mkdir('', folder);
});

test.afterEach(async ({ page }) => {
  if (folder) await server(page).remove(folder);
  if (madeTag) await server(page).dropTag(madeTag);
  madeTag = '';
});

test('browses into a folder and opens a text file', async ({ page }) => {
  const api = server(page);
  await api.mkdir(folder, 'Inner');
  await api.put(`${folder}/Inner`, 'notes.txt', 'alpha\nbeta\ngamma\n');

  const top = await open(page);
  await option(top, 'Inner').click();
  await expect(page).toHaveURL(new RegExp(`/files/${escape(folder)}/Inner/?$`));
  const inner = page.getByRole('listbox', { name: 'Contents of Inner' });
  await option(inner, 'notes.txt').click();

  await expect(page.getByRole('heading', { name: 'notes.txt' })).toBeVisible();
  const text = page.getByRole('document', { name: 'Contents of notes.txt' });
  await expect(text).toContainText('beta');
  await expect(page.getByText('3 lines', { exact: false })).toBeVisible();

  // Find highlights and counts.
  await page.getByRole('searchbox', { name: 'Find in file' }).fill('a');
  await expect(page.getByText(/^1 of \d+$/)).toBeVisible();

  await page.getByRole('button', { name: 'Back to Inner' }).click();
  await expect(inner).toBeVisible();
  // No sideways scrolling on any screen size.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

test('uploads with the picker, and the file shows in the list', async ({ page }) => {
  const list = await open(page);
  const chooser = page.waitForEvent('filechooser');
  // The toolbar's menu (an empty folder offers its own "Upload files…" too).
  await page.getByRole('toolbar', { name: 'Folder tools' }).getByRole('button', { name: 'Upload', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Upload files…' }).click();
  await (await chooser).setFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from e2e\n') });

  await expect(option(list, 'hello.txt')).toBeVisible({ timeout: 30_000 });
  expect((await server(page).raw(`${folder}/hello.txt`)).toString()).toBe('hello from e2e\n');
});

test('makes, renames and deletes a folder, with Undo', async ({ page }) => {
  const list = await open(page);
  await page.getByRole('toolbar', { name: 'Folder tools' }).getByRole('button', { name: 'New folder…' }).click();
  const made = page.getByRole('dialog', { name: 'New folder' });
  await made.getByRole('textbox', { name: 'Folder name' }).fill('Drafts');
  await made.getByRole('button', { name: 'Create' }).click();
  await expect(option(list, 'Drafts')).toBeVisible();

  await tick(list, 'Drafts');
  await selectionAction(page, 'Rename…');
  const rename = page.getByRole('dialog', { name: 'Rename folder' });
  await rename.getByRole('textbox', { name: 'New name' }).fill('Final');
  await rename.getByRole('button', { name: 'Rename' }).click();
  await expect(option(list, 'Final')).toBeVisible();
  await expect(option(list, 'Drafts')).toHaveCount(0);

  await tick(list, 'Final');
  await selectionAction(page, 'Delete');
  await expect(option(list, 'Final')).toHaveCount(0);
  // The delete's own toast (the rename's offers Undo too).
  await page.getByRole('status').filter({ hasText: 'Deleted Final' }).getByRole('button', { name: 'Undo' }).click();
  await expect(option(list, 'Final')).toBeVisible();

  await tick(list, 'Final');
  await selectionAction(page, 'Delete');
  await expect(option(list, 'Final')).toHaveCount(0);
  // The delete is sent when Undo runs out.
  await expect.poll(() => server(page).names(folder), { timeout: 20_000 }).not.toContain('Final');
});

test('moves a file into another folder with the folder picker', async ({ page }) => {
  const api = server(page);
  await api.mkdir(folder, 'Dest');
  await api.put(folder, 'a.txt', 'a');
  const list = await open(page);

  await tick(list, 'a.txt');
  await selectionAction(page, 'Move to…');
  const picker = page.getByRole('dialog', { name: 'Move a.txt to…' });
  await picker.getByRole('button', { name: 'Dest' }).click();
  await picker.getByRole('button', { name: 'Move here' }).click();

  await expect(option(list, 'a.txt')).toHaveCount(0);
  await expect.poll(() => api.names(`${folder}/Dest`)).toContain('a.txt');
});

test('edits a text file and keeps its Windows line endings', async ({ page }) => {
  const api = server(page);
  await api.put(folder, 'win.txt', 'one\r\ntwo\r\n');
  await page.goto(`/edit/${encodeURIComponent(folder)}/win.txt`);
  const area = page.getByRole('textbox', { name: 'Contents of win.txt' });
  await expect(area).toHaveValue('one\ntwo\n', { timeout: 20_000 });
  await area.fill('one\ntwo\nthree\n');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  await area.press('Control+s');
  await expect(page.getByText('All changes saved')).toBeVisible();
  expect((await api.raw(`${folder}/win.txt`)).toString()).toBe('one\r\ntwo\r\nthree\r\n');
});

test('follows a log live, through a name the stream route needs encoded twice', async ({ page }) => {
  await server(page).put(folder, 'app 100%.log', 'start\nready\n');
  const list = await open(page);
  await option(list, 'app 100%.log').click();
  await expect(page.getByRole('document', { name: 'Contents of app 100%.log' })).toContainText('ready');
  await page.getByRole('button', { name: 'Follow new lines' }).click();
  const log = page.getByRole('log', { name: 'New lines in app 100%.log' });
  await expect(log).toContainText('ready', { timeout: 20_000 });
  await expect(page.getByRole('status').filter({ hasText: 'Live' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop following' }).click();
  await expect(page.getByRole('document', { name: 'Contents of app 100%.log' })).toBeVisible();
});

test('shows a picture and a PDF, and downloads a file', async ({ page }) => {
  // The kept transfer engine saves through the browser's Save dialog where it
  // has one (Chromium); a test can't answer that dialog, so take its other way.
  await page.addInitScript(() => Object.defineProperty(globalThis, 'showSaveFilePicker', { value: undefined, configurable: true }));
  const api = server(page);
  await api.put(folder, 'dot.png', PNG);
  await api.put(folder, 'doc.pdf', tinyPdf());
  const list = await open(page);

  await option(list, 'dot.png').click();
  const picture = page.getByRole('img', { name: 'dot.png' });
  await expect(picture).toBeVisible();
  expect(await picture.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(1);
  // A 1×1 picture fits at 100% (never enlarged); Zoom in goes to the next step.
  const zoom = page.getByRole('toolbar', { name: 'Picture tools' }).locator('.files-media-zoom');
  await expect(zoom).toHaveText('100%');
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(zoom).toHaveText('150%');

  // Pictures and PDFs step through the folder's media with Next.
  await page.goto(`/files/${encodeURIComponent(folder)}/doc.pdf`);
  const pageOne = page.getByRole('img', { name: 'Page 1 of 1' });
  await expect(pageOne.locator('canvas')).toBeVisible({ timeout: 30_000 });

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download' }).first().click();
  expect((await download).suggestedFilename()).toBe('doc.pdf');
});

test('stars and tags a file, then finds it both ways', async ({ page }) => {
  const api = server(page);
  await api.put(folder, 'plan.md', '# plan\n');
  const tag = `e2e${Date.now().toString(36)}`;
  madeTag = tag;
  const list = await open(page);

  await tick(list, 'plan.md');
  await selectionAction(page, 'Star');
  await expect(option(list, 'plan.md')).toContainText('Starred');

  await tick(list, 'plan.md');
  await selectionAction(page, 'Tags…');
  const dialog = page.getByRole('dialog', { name: 'Tags for plan.md' });
  const field = dialog.getByRole('combobox', { name: 'Tags' }).or(dialog.getByRole('textbox', { name: 'Tags' }));
  await field.fill(tag);
  // Enter once the suggestions caught up, so it picks "new tag" at once.
  await expect(page.getByRole('option', { name: new RegExp(tag) })).toBeVisible();
  await field.press('Enter');
  // The new tag is in the field (it is made when the dialog saves).
  await expect(dialog.getByText(tag, { exact: true })).toBeVisible();
  // The suggestions come back for another pick and cover the buttons: click
  // away from the field, as a person would.
  await dialog.getByRole('heading', { name: 'Tags for plan.md' }).click();
  await expect(field).not.toHaveAttribute('aria-expanded', 'true');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(option(list, 'plan.md')).toContainText(tag);

  // The tag filters the folder; the URL keeps it.
  await page.goto(`/files/${encodeURIComponent(folder)}/?tag=${tag}`);
  await expect(page.getByText(`Tagged ${tag}`)).toBeVisible();
  await expect(option(page.getByRole('listbox'), 'plan.md')).toBeVisible();

  await page.goto('/files/?starred=1');
  const starred = page.getByRole('listbox', { name: 'Contents of Starred' });
  await expect(option(starred, 'plan.md')).toBeVisible({ timeout: 20_000 });
  await tick(starred, 'plan.md');
  await selectionAction(page, 'Remove star');
  await expect(option(starred, 'plan.md')).toHaveCount(0);
});

test('the folder view and the text view pass an accessibility check', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'one size is enough for axe');
  await server(page).put(folder, 'readme.txt', 'hello\n');
  const list = await open(page);
  await expect(option(list, 'readme.txt')).toBeVisible();
  const browse = await new AxeBuilder({ page }).include('.files-screen').analyze();
  expect(browse.violations.map((violation) => `${violation.id}: ${violation.nodes.length}`)).toEqual([]);

  await option(list, 'readme.txt').click();
  await expect(page.getByRole('document', { name: 'Contents of readme.txt' })).toContainText('hello');
  const view = await new AxeBuilder({ page }).include('.files-screen').analyze();
  expect(view.violations.map((violation) => `${violation.id}: ${violation.nodes.length}`)).toEqual([]);
});
