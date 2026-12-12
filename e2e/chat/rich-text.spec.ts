// The composer formats like a word processor: bold from the keyboard, italic
// from the format bar, an Excel copy pasted as a table. The other person sees
// real formatting, never asterisks.
import { test, type Page } from '@playwright/test';
import { expect, directChatId, richComposer, seat, unique, type Seat } from './helpers';

test.describe.configure({ mode: 'serial' });

/** What Excel puts on the clipboard: class styles in a <style> block, and a picture of the copy. */
function excelHtml(stamp: string): string {
  return (
    '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8">' +
    '<style><!--table {mso-displayed-decimal-separator:"\\."; mso-displayed-thousand-separator:"\\,";} ' +
    '.xl65 {font-weight:700; color:#C00000; mso-number-format:General; border:.5pt solid windowtext;} .xl66 {font-style:italic;}--></style></head>' +
    '<body link="#0563C1"><table border=0 cellpadding=0 cellspacing=0 width=192 style="border-collapse:collapse;width:144pt"><col width=64 span=3 style="width:48pt">' +
    `<!--StartFragment--><tr height=20><td height=20 class=xl65 width=64>Item ${stamp}</td><td class=xl65 width=64>Qty</td><td class=xl65 width=64>Price</td></tr>` +
    '<tr height=20><td height=20 class=xl66>Tea</td><td align=right>2</td><td align=right>3.50</td></tr>' +
    '<tr height=20><td height=20>Coffee</td><td align=right>1</td><td align=right>4.25</td></tr><!--EndFragment--></table></body></html>'
  );
}

async function pasteHtml(page: Page, html: string, text: string): Promise<void> {
  await page.locator('.chat-editor[role="textbox"]').evaluate(
    (el, data) => {
      const transfer = new DataTransfer();
      transfer.setData('text/html', data.html);
      transfer.setData('text/plain', data.text);
      (el as HTMLElement).focus();
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    },
    { html, text },
  );
}

test.describe('rich text in chat', () => {
  let ana: Seat;
  let ben: Seat;
  let convId = '';

  test.beforeAll(async ({ browser }, testInfo) => {
    if (testInfo.project.name !== 'desktop') return;
    ben = await seat(browser, 'ben', '/chat');
    ana = await seat(browser, 'ana', '/chat');
    convId = await directChatId(ana.page, 'ben');
  });

  test.afterAll(async () => {
    await ana?.context.close();
    await ben?.context.close();
  });

  test('bold, italic and a pasted Excel table reach the other person as formatting', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'two browsers: desktop only');
    await ben.page.goto(`/chat?c=${convId}`);
    await ana.page.goto(`/chat?c=${convId}`);
    const box = await richComposer(ana.page);
    const tag = unique('fmt');
    await box.click();
    await box.pressSequentially(`${tag} plain `);
    await box.press('ControlOrMeta+b');
    await box.pressSequentially('strong words');
    await box.press('ControlOrMeta+b');
    await box.pressSequentially(' then ');
    await ana.page.getByRole('button', { name: 'Formatting' }).click();
    const bar = ana.page.getByRole('toolbar', { name: 'Text formatting' });
    await expect(bar).toBeVisible();
    const italic = bar.getByRole('button', { name: 'Italic' });
    await italic.click();
    await expect(italic).toHaveAttribute('aria-pressed', 'true');
    await box.pressSequentially('slanted');
    // Asterisks typed are text, not formatting.
    await italic.click();
    await box.pressSequentially(' and *stars*');
    await expect(box.locator('strong')).toHaveText('strong words');
    await expect(box.locator('em')).toHaveText('slanted');
    await box.press('Enter');
    await expect(box).toHaveText('');

    const got = ben.page.locator('.chat-msg-theirs', { hasText: tag });
    await expect(got).toBeVisible({ timeout: 20_000 });
    const text = got.locator('.chat-msg-text');
    await expect(text.locator('strong')).toHaveText('strong words');
    await expect(text.locator('em')).toHaveText('slanted');
    await expect(text).toContainText(`${tag} plain strong words then slanted and *stars*`);
    await expect(text).not.toContainText('**');

    // An Excel copy pastes as a table: cells, bold header, italic kept; colours dropped.
    const stamp = Date.now().toString(36);
    await pasteHtml(ana.page, excelHtml(stamp), `Item ${stamp}\tQty\tPrice\nTea\t2\t3.50\nCoffee\t1\t4.25\n`);
    await expect(box.locator('table td, table th')).toHaveCount(9);
    await expect(box.locator('table strong').first()).toHaveText(`Item ${stamp}`);
    await ana.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(box).toHaveText('');

    const sheet = ben.page.locator('.chat-msg-theirs', { hasText: `Item ${stamp}` }).locator('table.chat-table');
    await expect(sheet).toBeVisible({ timeout: 20_000 });
    await expect(sheet.locator('tr')).toHaveCount(3);
    await expect(sheet.locator('td, th')).toHaveCount(9);
    await expect(sheet.locator('strong').first()).toHaveText(`Item ${stamp}`);
    await expect(sheet.locator('em')).toHaveText('Tea');
    await expect(sheet).toContainText('4.25');
    // Cells show their lines.
    const border = await sheet.locator('td').first().evaluate((cell) => getComputedStyle(cell).borderTopWidth);
    expect(border).not.toBe('0px');
  });
});
