// What the server needs to know about each section of the new web app: the URL
// patterns it answers, its plugin, and whether it is staging-only. The build
// stores this in aird/static/app/manifest.json; aird/next/shell.py reads it to
// decide which URLs get the new UI, so a section never edits a server file.
//
// Each web/src/apps/<id>/manifest.ts is bundled for Node with its lazy imports
// left out (they are never called here) and imported. A manifest whose own
// imports touch the DOM fails the build, which is the point: manifests stay tiny.
import { build } from 'esbuild';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** First URL segments the server keeps for itself. */
const RESERVED = new Set(['api', 'static', 'ws', 'shared', 'login', 'logout', 'auth', 'health']);
const SECTION_ID = /^[a-z][a-z0-9-]*$/;

function firstSegment(pattern) {
  return pattern.split('/').find(Boolean) ?? '';
}

function describe(id, manifest) {
  const where = `web/src/apps/${id}/manifest.ts`;
  if (!manifest || manifest.id !== id) throw new Error(`${where}: its id must be '${id}'`);
  const routes = (manifest.routes ?? []).map((route) => route.path);
  for (const pattern of routes) {
    const first = firstSegment(pattern);
    if (!first || first.startsWith(':') || first.includes('*')) {
      throw new Error(`${where}: route '${pattern}' must start with a fixed segment, such as '/${id}'`);
    }
    if (RESERVED.has(first)) throw new Error(`${where}: route '${pattern}' uses the reserved segment '/${first}'`);
  }
  return {
    id,
    plugin: manifest.plugin ?? null,
    staging: Boolean(manifest.staging),
    routes,
    nav: manifest.nav?.path ?? null,
  };
}

/** Every section, in id order: { id, plugin, staging, routes, nav }. */
export async function readSections(root) {
  const appsDir = path.join(root, 'web/src/apps');
  if (!existsSync(appsDir)) return [];
  const ids = readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SECTION_ID.test(entry.name))
    .map((entry) => entry.name)
    .filter((id) => existsSync(path.join(appsDir, id, 'manifest.ts')))
    .sort();
  if (!ids.length) return [];
  const tmp = path.join(root, 'node_modules/.cache/aird-web-sections');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    await build({
      entryPoints: Object.fromEntries(ids.map((id) => [id, path.join(appsDir, id, 'manifest.ts')])),
      outdir: tmp,
      outExtension: { '.js': '.mjs' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      loader: { '.css': 'empty', '.woff2': 'empty', '.png': 'empty', '.svg': 'empty' },
      tsconfig: path.join(root, 'web/tsconfig.json'),
      logLevel: 'error',
      plugins: [
        {
          name: 'lazy-imports-stay-out',
          setup(b) {
            b.onResolve({ filter: /.*/ }, (args) =>
              args.kind === 'dynamic-import' ? { path: args.path, external: true } : undefined,
            );
          },
        },
      ],
    });
    const out = [];
    for (const id of ids) {
      const url = `${pathToFileURL(path.join(tmp, `${id}.mjs`)).href}?t=${Date.now()}`;
      out.push(describe(id, (await import(url)).default));
    }
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
