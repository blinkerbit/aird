#!/usr/bin/env node
// Build the new web app (web/) into aird/static/app/.
//
//   npm run web:build            production build (minified, size limits enforced)
//   npm run web:build -- --dev   unminified, size limits reported but not enforced
//   npm run web:watch            rebuild on change (implies --dev)
//
// Output: hashed entry and chunk files, one CSS file, and manifest.json naming
// them and listing each section's URLs for the server (scripts/web-sections.mjs).
// Entries: the shell (app), the engine worker (worker), guest pages
// (public-<id>, web/src/public/<id>/main.tsx) and section workers (worker-<name>,
// web/src/apps/<id>/workers/<name>.worker.ts, where <name> is <id> or <id>-<job>);
// the shell page hands section workers' URLs to workerUrl() in '@shell'.
// Files from the previous builds stay (open tabs still load them); only files
// that none of the last KEEP_BUILDS manifests mention are removed.
import { build, context } from 'esbuild';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { generate } from './gen-web.mjs';
import { readSections } from './web-sections.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outdir = path.join(root, 'aird/static/app');
const KEEP_BUILDS = 3;
const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');
const dev = watch || args.has('--dev');

function entryPoints() {
  const entries = {};
  const add = (name, rel) => {
    if (existsSync(path.join(root, rel))) entries[name] = path.join(root, rel);
  };
  add('app', 'web/src/shell/main.tsx');
  add('worker', 'web/src/engine/worker/main.ts');
  const publicDir = path.join(root, 'web/src/public');
  if (existsSync(publicDir)) {
    for (const id of readdirSync(publicDir).sort()) add(`public-${id}`, `web/src/public/${id}/main.tsx`);
  }
  for (const [name, file] of Object.entries(sectionWorkers())) entries[`worker-${name}`] = file;
  return entries;
}

const WORKER_FILE = /^([a-z][a-z0-9-]*)\.worker\.ts$/;

/** Section workers by name: web/src/apps/<id>/workers/<name>.worker.ts, <name> being <id> or <id>-<job>. */
function sectionWorkers() {
  const found = {};
  const appsDir = path.join(root, 'web/src/apps');
  if (!existsSync(appsDir)) return found;
  for (const id of readdirSync(appsDir).sort()) {
    const dir = path.join(appsDir, id, 'workers');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.worker.ts')) continue;
      const where = `web/src/apps/${id}/workers/${file}`;
      const name = WORKER_FILE.exec(file)?.[1];
      if (!name || (name !== id && !name.startsWith(`${id}-`))) {
        throw new Error(`${where}: name a section worker ${id}-<job>.worker.ts (lower case letters, digits, hyphens)`);
      }
      if (found[name]) throw new Error(`${where}: another section worker is also named ${name}`);
      found[name] = path.join(dir, file);
    }
  }
  return found;
}

const esbuildOptions = (entries) => ({
  entryPoints: entries,
  outdir,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022', 'chrome111', 'safari16.4', 'firefox115'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  entryNames: '[name]-[hash]',
  chunkNames: 'chunks/[name]-[hash]',
  assetNames: 'assets/[name]-[hash]',
  loader: { '.woff2': 'file', '.png': 'file', '.svg': 'file' },
  define: { 'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production') },
  minify: !dev,
  sourcemap: 'linked',
  legalComments: 'linked',
  metafile: true,
  logLevel: 'warning',
  tsconfig: path.join(root, 'web/tsconfig.json'),
});

function shortHash(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 12);
}

/** One SHA-256 over every file's (sorted by name), as scripts/verify-build.mjs computes it. */
function buildFingerprint(hashes) {
  const lines = Object.keys(hashes).sort().map((file) => `${file} ${hashes[file]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}

function buildCss() {
  const input = path.join(root, 'web/src/styles/app.css');
  if (!existsSync(input)) return null;
  const tmp = path.join(outdir, '.app.css.tmp');
  execFileSync(
    path.join(root, 'node_modules/.bin/tailwindcss'),
    ['-i', input, '-o', tmp, ...(dev ? [] : ['--minify'])],
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const css = readFileSync(tmp);
  rmSync(tmp);
  const name = `app-${shortHash(css)}.css`;
  writeFileSync(path.join(outdir, name), css);
  return name;
}

/** Output file (relative to outdir) -> its static import closure. */
function closure(metafile, start) {
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const dep of metafile.outputs[file]?.imports ?? []) {
      if (dep.kind === 'import-statement' && !dep.external) stack.push(dep.path);
    }
  }
  return seen;
}

function gz(file) {
  return gzipSync(readFileSync(path.join(root, file)), { level: 9 }).length;
}

function checkBudgets(metafile, entryOutputs) {
  const budgets = JSON.parse(readFileSync(path.join(root, 'web/budgets.json'), 'utf8')).gzipBytes;
  const problems = [];
  const report = [];
  const sum = (files) => [...files].filter((f) => f.endsWith('.js')).reduce((n, f) => n + gz(f), 0);
  const initial = entryOutputs.app ? closure(metafile, entryOutputs.app) : new Set();
  const measure = (label, files, limit) => {
    const size = sum(files);
    report.push(`${label}: ${(size / 1024).toFixed(1)} KB gz (limit ${(limit / 1024).toFixed(0)} KB)`);
    if (size > limit) problems.push(`${label} is ${size} bytes gzipped; the limit is ${limit}.`);
  };
  if (entryOutputs.app) measure('initial app JS', initial, budgets.initial);
  if (entryOutputs.worker) measure('engine worker', closure(metafile, entryOutputs.worker), budgets.worker);
  for (const [name, file] of Object.entries(entryOutputs)) {
    if (name.startsWith('public-')) measure(name, closure(metafile, file), budgets.public);
    else if (name.startsWith('worker-')) measure(`section ${name}`, closure(metafile, file), budgets.worker);
  }
  for (const [file, info] of Object.entries(metafile.outputs)) {
    const match = /^web\/src\/apps\/([^/]+)\//.exec(info.entryPoint ?? '');
    if (!match || !file.endsWith('.js')) continue;
    if (/\/i18n\/[^/]+\.json$/.test(info.entryPoint)) continue; // translations, tiny
    if (/\/workers\/[^/]+\.worker\.ts$/.test(info.entryPoint)) continue; // section workers, measured above
    const own = [...closure(metafile, file)].filter((f) => !initial.has(f));
    measure(`section ${match[1]} (${path.basename(info.entryPoint)})`, own, budgets.section);
  }
  return { problems, report };
}

function writeManifest(metafile, cssName, sections) {
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const entryOutputs = {};
  const byEntry = new Map(
    Object.entries(entryPoints()).map(([name, abs]) => [rel(abs), name]),
  );
  for (const [file, info] of Object.entries(metafile.outputs)) {
    const name = byEntry.get(info.entryPoint ?? '');
    if (name && file.endsWith('.js')) entryOutputs[name] = file;
  }
  const strip = (file) => path.relative(outdir, path.join(root, file)).split(path.sep).join('/');
  const files = Object.keys(metafile.outputs).map(strip);
  if (cssName) files.push(cssName);
  const buildId = shortHash(Buffer.from([...files].sort().join('\n')));
  const entries = {};
  for (const [name, file] of Object.entries(entryOutputs)) {
    const preload = [...closure(metafile, file)].filter((f) => f !== file && f.endsWith('.js')).map(strip);
    entries[name] = { js: strip(file), preload, ...(name === 'app' && cssName ? { css: cssName } : {}) };
  }
  // Each route's screen chunk and what it imports, beyond the app's own: the
  // page preloads them for the screen it opens on, so they load alongside the
  // app instead of after it (aird/next/shell.py).
  const initial = entryOutputs.app ? closure(metafile, entryOutputs.app) : new Set();
  const chunkOf = new Map(
    Object.entries(metafile.outputs)
      .filter(([file, info]) => info.entryPoint && file.endsWith('.js'))
      .map(([file, info]) => [info.entryPoint, file]),
  );
  const described = sections.map(({ screens, ...section }) => {
    const preload = {};
    for (const [pattern, source] of Object.entries(screens ?? {})) {
      const chunk = chunkOf.get(source);
      if (chunk) preload[pattern] = [...closure(metafile, chunk)].filter((f) => f.endsWith('.js') && !initial.has(f)).map(strip);
    }
    return { ...section, preload };
  });
  // What an outside check compares (scripts/verify-build.mjs, docs/e2ee-plan.md §10):
  // each file's SHA-256, and one fingerprint for the whole build.
  const hashes = {};
  for (const file of [...files].sort()) hashes[file] = createHash('sha256').update(readFileSync(path.join(outdir, file))).digest('base64url');
  const fingerprint = buildFingerprint(hashes);
  const manifest = { build: buildId, fingerprint, entries, sections: described, files: files.sort(), hashes };
  mkdirSync(path.join(outdir, 'manifests'), { recursive: true });
  writeFileSync(path.join(outdir, 'manifests', `${buildId}.json`), JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(outdir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { manifest, entryOutputs };
}

function prune() {
  const dir = path.join(outdir, 'manifests');
  const kept = readdirSync(dir)
    .map((name) => ({ name, time: statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  for (const old of kept.slice(KEEP_BUILDS)) rmSync(path.join(dir, old.name));
  const live = new Set(['manifest.json']);
  for (const { name } of kept.slice(0, KEEP_BUILDS)) {
    const files = JSON.parse(readFileSync(path.join(dir, name), 'utf8')).files;
    for (const file of files) {
      live.add(file);
      live.add(`${file}.map`);
      live.add(`${file}.LEGAL.txt`);
    }
  }
  const walk = (sub) => {
    for (const entry of readdirSync(path.join(outdir, sub), { withFileTypes: true })) {
      const relPath = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (relPath !== 'manifests') walk(relPath);
      } else if (!live.has(relPath)) {
        rmSync(path.join(outdir, relPath));
      }
    }
  };
  walk('');
}

async function once() {
  await generate();
  mkdirSync(outdir, { recursive: true });
  const entries = entryPoints();
  if (!Object.keys(entries).length) {
    console.log('build-web: no entry points yet');
    return true;
  }
  const result = await build(esbuildOptions(entries));
  const cssName = buildCss();
  const { manifest, entryOutputs } = writeManifest(result.metafile, cssName, await readSections(root));
  prune();
  const { problems, report } = checkBudgets(result.metafile, entryOutputs);
  console.log(`build-web: build ${manifest.build}\n  ${report.join('\n  ')}`);
  if (problems.length) {
    console.error(`build-web: over budget:\n  ${problems.join('\n  ')}`);
    return dev;
  }
  return true;
}

if (watch) {
  await generate();
  const ctx = await context({
    ...esbuildOptions(entryPoints()),
    plugins: [
      {
        name: 'aird-manifest',
        setup(b) {
          b.onEnd(async (result) => {
            if (result.errors.length || !result.metafile) return;
            const cssName = buildCss();
            try {
              const { manifest } = writeManifest(result.metafile, cssName, await readSections(root));
              console.log(`build-web: rebuilt ${manifest.build}`);
            } catch (error) {
              console.error(`build-web: ${error.message}`);
            }
          });
        },
      },
    ],
  });
  await ctx.watch();
  console.log('build-web: watching web/ …');
} else if (!(await once())) {
  process.exit(1);
}
