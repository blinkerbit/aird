// Accessibility checks for Calendar, Contacts and Booking pages: axe's WCAG 2.x
// A and AA rules, failing on serious and critical problems.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** The serious and critical problems axe finds on the page (or inside `include`). */
export async function seriousProblems(page: Page, where: string, include?: string): Promise<string[]> {
  const builder = new AxeBuilder({ page }).withTags(WCAG);
  if (include) builder.include(include);
  const results = await builder.analyze();
  return results.violations
    .filter((item) => item.impact === 'serious' || item.impact === 'critical')
    .map((item) => `${where}: ${item.id} (${item.help}) at ${item.nodes.map((node) => node.target.join(' ')).join(', ')}`);
}

export async function expectAccessible(page: Page, where: string, include?: string): Promise<void> {
  expect(await seriousProblems(page, where, include)).toEqual([]);
}

/** One of Aird's themes on the page (web/src/kit/tokens THEMES). */
export async function setTheme(page: Page, theme: string): Promise<void> {
  await page.evaluate((name) => document.documentElement.setAttribute('data-theme', name), theme);
}
