#!/usr/bin/env node
// Create web/features/<section>.yml from the mail/calendar feature catalog.
//
//   node scripts/gen-features.mjs <catalog.md> [--force]
//
// Each top-level bullet in the catalog's numbered sections becomes one item with
// status "todo" and no test yet. Sections then own their file: they mark items
// doing/done/dropped and name the test that covers each one. Existing files are
// left alone unless --force is given.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [catalogPath, ...rest] = process.argv.slice(2);
const force = rest.includes('--force');
if (!catalogPath) {
  console.error('usage: node scripts/gen-features.mjs <catalog.md> [--force]');
  process.exit(2);
}

// Catalog section number -> owning section (web/src/apps/<id> or "shell").
const OWNER = {
  1: 'mail', 2: 'mail', 3: 'mail', 4: 'mail', 5: 'mail', 6: 'mail',
  7: 'calendar', 8: 'contacts', 9: 'mail', 10: 'profile', 11: 'mail',
  12: 'shell', 13: 'booking', 14: 'profile', 15: 'shell', 16: 'shell', 17: 'shell',
};

const slug = (text) =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'item';

function sources(text) {
  const match = /\(([^()]*)\)\s*$/.exec(text);
  if (!match) return [];
  const tags = new Set();
  for (const part of match[1].split(/[,;]/)) {
    const token = /^\s*(New|B|S|A)\b/.exec(part);
    if (token) tags.add(token[1]);
  }
  return [...tags];
}

const lines = readFileSync(catalogPath, 'utf8').split('\n');
const bySection = new Map();
let section = null;
let item = null;
const flush = () => {
  if (!item) return;
  const owner = OWNER[section.number];
  if (!bySection.has(owner)) bySection.set(owner, []);
  const detail = item.lines.join('\n').trim();
  bySection.get(owner).push({
    id: `${owner}.${section.number}.${slug(item.title)}`,
    title: item.title,
    from: `catalog ${section.number}. ${section.title}`,
    sources: sources(item.lines.join(' ')),
    status: 'todo',
    test: null,
    ...(detail ? { detail } : {}),
  });
  item = null;
};

for (const line of lines) {
  const heading = /^## (\d+)\. (.+)$/.exec(line);
  if (heading) {
    flush();
    section = { number: Number(heading[1]), title: heading[2].trim() };
    continue;
  }
  if (/^## /.test(line)) {
    flush();
    section = null;
    continue;
  }
  if (!section || !OWNER[section.number]) continue;
  const top = /^- (.*)$/.exec(line);
  if (top) {
    flush();
    const bold = /^\*\*(.+?)\*\*[:.]?\s*(.*)$/.exec(top[1]);
    const title = bold ? bold[1] : top[1].replace(/\s*\([^()]*\)\s*$/, '').slice(0, 80);
    item = { title, lines: [bold ? bold[2] : top[1]].filter(Boolean) };
    continue;
  }
  if (item && /^\s+- /.test(line)) item.lines.push(line.replace(/^\s+- /, '- '));
}
flush();

mkdirSync(path.join(root, 'web/features'), { recursive: true });
for (const [owner, items] of bySection) {
  const seen = new Map();
  for (const entry of items) {
    const count = (seen.get(entry.id) ?? 0) + 1;
    seen.set(entry.id, count);
    if (count > 1) entry.id = `${entry.id}-${count}`;
  }
  const file = path.join(root, 'web/features', `${owner}.yml`);
  if (existsSync(file) && !force) {
    console.log(`gen-features: kept ${path.relative(root, file)}`);
    continue;
  }
  const header = [
    `# Features owned by "${owner}", from the mail/calendar feature catalog.`,
    '# status: todo | doing | done | dropped (dropped needs a reason in note).',
    '# test: the test file or e2e title that proves the item works.',
    '# Sources: S Stalwart, B Bulwark (checklist only, never its code), A Aird, New.',
    '',
  ].join('\n');
  writeFileSync(file, header + stringify({ section: owner, items }, { lineWidth: 100 }));
  console.log(`gen-features: wrote ${path.relative(root, file)} (${items.length} items)`);
}
