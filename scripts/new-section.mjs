#!/usr/bin/env node
// Create a section in the standard shape:
//
//   npm run web:new-section -- <id> [--plugin <plugin-id>] [--path /<url>] [--order <n>]
//
// Writes web/src/apps/<id>/{manifest.ts, <Name>Screen.tsx, <id>.css, i18n/en.json,
// <id>.test.tsx}, e2e/<id>/<id>.spec.ts and web/features/<id>.yml (if missing),
// then regenerates the registries. Nothing shared is edited: the section appears
// in the shell because the build collects every manifest.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from './gen-web.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const id = args.find((arg) => !arg.startsWith('--') && !args[args.indexOf(arg) - 1]?.startsWith('--'));
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

if (!id || !/^[a-z][a-z0-9-]*$/.test(id)) {
  console.error('usage: npm run web:new-section -- <id> [--plugin <id>] [--path /url] [--order n]');
  console.error('  <id>: lower-case letters, digits and dashes, starting with a letter');
  process.exit(2);
}

const dir = path.join(root, 'web/src/apps', id);
if (existsSync(dir)) {
  console.error(`new-section: web/src/apps/${id} already exists`);
  process.exit(1);
}

const pascal = id.replace(/(^|-)([a-z0-9])/g, (_, __, c) => c.toUpperCase());
const plugin = option('plugin', null);
const urlPath = option('path', `/${id}`);
const order = Number(option('order', '100'));

const files = {
  [`web/src/apps/${id}/manifest.ts`]: `// The ${id} section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: '${id}',
  title: '${id}.title',
  icon: '${id}',
  plugin: ${plugin ? `'${plugin}'` : 'null'},
  nav: { order: ${order}, path: '${urlPath}' },
  routes: [{ path: '${urlPath}', load: () => import('./${pascal}Screen') }],
};

export default manifest;
`,
  [`web/src/apps/${id}/${pascal}Screen.tsx`]: `import type { RouteProps } from '@contracts/section';
import { t } from '@shell';

export default function ${pascal}Screen(_props: Readonly<RouteProps>) {
  return (
    <section class="${id}-screen p-4">
      <h1 class="text-xl font-semibold">{t('${id}.title')}</h1>
    </section>
  );
}
`,
  [`web/src/apps/${id}/${id}.css`]: `/* Styles for the ${id} section only. Prefer Tailwind/daisyUI classes and kit
   components; use theme tokens (var(--color-…), var(--motion-…)), never raw colours. */
.${id}-screen {
  min-height: 100%;
}
`,
  [`web/src/apps/${id}/i18n/en.json`]: `${JSON.stringify({ title: pascal.replace(/([a-z])([A-Z])/g, '$1 $2') }, null, 2)}\n`,
  [`web/src/apps/${id}/${id}.test.tsx`]: `import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import manifest from './manifest';

describe('${id} section', () => {
  it('declares a route that renders', async () => {
    const route = manifest.routes[0];
    expect(route).toBeDefined();
    const { default: Screen } = await route!.load();
    render(<Screen params={{}} query={{}} />);
    expect(screen.getByRole('heading')).toBeTruthy();
  });
});
`,
  [`e2e/${id}/${id}.spec.ts`]: `import { expect, test } from '@playwright/test';

test('${id} opens', async ({ page }) => {
  await page.goto('${urlPath}');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
`,
};

const featureFile = `web/features/${id}.yml`;
if (!existsSync(path.join(root, featureFile))) {
  files[featureFile] = `# Features owned by "${id}".
# status: todo | doing | done | dropped (dropped needs a reason in note).
# test: the test file or e2e title that proves the item works.
section: ${id}
items: []
`;
}

for (const [rel, content] of Object.entries(files)) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  console.log(`new-section: wrote ${rel}`);
}
await generate();
console.log(`new-section: registered "${id}". Ask the foundation session to add it to web/OWNERS.json.`);
