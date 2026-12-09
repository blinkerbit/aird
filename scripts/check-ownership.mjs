#!/usr/bin/env node
// Check web/OWNERS.json.
//
// On a side-session branch (next/<owner>, or AIRD_OWNER=<owner>): every file
// changed since the branch left aird-next must belong to <owner>.
// Everywhere: every file in the tree has exactly one owner (the most specific
// matching pattern wins; equal specificity from two owners is an error).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cfg = JSON.parse(readFileSync(path.join(root, 'web/OWNERS.json'), 'utf8'));

const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** Length of the pattern before its first wildcard: longer is more specific. */
function specificity(pattern) {
  const at = pattern.search(/[*?[{]/);
  return at < 0 ? pattern.length + 1000 : at;
}

const rules = Object.entries(cfg.owners).flatMap(([owner, { paths }]) =>
  paths.map((pattern) => ({ owner, pattern, weight: specificity(pattern) })),
);

function ownerOf(file) {
  let best = null;
  let tie = null;
  for (const rule of rules) {
    if (!path.matchesGlob(file, rule.pattern)) continue;
    if (!best || rule.weight > best.weight) {
      best = rule;
      tie = null;
    } else if (rule.weight === best.weight && rule.owner !== best.owner) {
      tie = rule;
    }
  }
  if (tie) return { owner: null, why: `${best.owner} (${best.pattern}) and ${tie.owner} (${tie.pattern})` };
  return { owner: best ? best.owner : cfg.defaultOwner, why: best ? best.pattern : 'default' };
}

const problems = [];
const tree = new Set([...git('ls-files'), ...git('ls-files', '--others', '--exclude-standard')]);
for (const file of tree) {
  const { owner, why } = ownerOf(file);
  if (!owner) problems.push(`${file}: claimed equally by ${why}`);
}

const branch = git('rev-parse', '--abbrev-ref', 'HEAD')[0] ?? '';
const owner =
  process.env.AIRD_OWNER ||
  (branch.startsWith(cfg.branchPrefix) ? branch.slice(cfg.branchPrefix.length) : '');
let checked = 0;
if (owner && owner !== cfg.defaultOwner) {
  if (!cfg.owners[owner]) {
    problems.push(`branch ${branch}: no owner "${owner}" in web/OWNERS.json`);
  } else {
    const base = git('merge-base', 'HEAD', cfg.integrationBranch)[0];
    const changed = new Set([
      ...git('diff', '--name-only', base),
      ...git('ls-files', '--others', '--exclude-standard'),
    ]);
    for (const file of changed) {
      checked += 1;
      const result = ownerOf(file);
      if (result.owner !== owner) {
        problems.push(`${file}: belongs to ${result.owner ?? '?'} (${result.why}), not ${owner}`);
      }
    }
  }
}

if (problems.length) {
  console.error(`check-ownership: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(
  owner && owner !== cfg.defaultOwner
    ? `check-ownership: ${checked} changed file(s), all owned by ${owner}`
    : `check-ownership: ${tree.size} file(s), each with one owner`,
);
