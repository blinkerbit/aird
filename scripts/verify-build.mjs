// Checks that a server sends the web app a release published, file by file
// (docs/e2ee-plan.md §10). The build writes every file's SHA-256 and one
// fingerprint into aird/static/app/manifest.json (scripts/build-web.mjs); this
// fetches that manifest and every file it lists, hashes what actually arrived,
// and prints the fingerprint of what was served.
//
//   node scripts/verify-build.mjs https://aird.example.com            print the served build's fingerprint
//   node scripts/verify-build.mjs https://aird.example.com <expected> also compare it with a published one
//   node scripts/verify-build.mjs --local [<expected>]          check the files on disk instead
//   node scripts/verify-build.mjs --dir <folder> [<expected>]   check a copy of a build somewhere else
//
// Exit 0: every file matches its hash (and the expected fingerprint, when given). Exit 1 otherwise.
// It reads only public files under /static/app/ and needs no sign-in. Source maps (*.map) a
// server keeps behind sign-in are skipped and counted: browsers never run them. One that is
// served is still checked.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const appDir = path.join(root, 'aird/static/app');

/** The same fingerprint scripts/build-web.mjs writes: one SHA-256 over every file's, sorted by name. */
function fingerprintOf(hashes) {
  const lines = Object.keys(hashes).sort().map((file) => `${file} ${hashes[file]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('base64url');

function reader(origin, dir) {
  if (!origin) return { manifest: async () => readFileSync(path.join(dir, 'manifest.json')), file: async (name) => readFileSync(path.join(dir, name)) };
  const base = new URL('/static/app/', origin);
  const get = async (name) => {
    const answer = await fetch(new URL(name, base), { cache: 'no-store', redirect: 'error' });
    if (!answer.ok) throw new Error(`${name}: HTTP ${answer.status}`);
    return Buffer.from(await answer.arrayBuffer());
  };
  return { manifest: () => get('manifest.json'), file: get };
}

async function main(argv) {
  const dirMode = argv[0] === '--dir';
  const local = argv[0] === '--local' || dirMode;
  const dir = dirMode ? path.resolve(argv[1] ?? '') : appDir;
  const rest = dirMode ? argv.slice(2) : argv.slice(1);
  const origin = local ? null : argv[0];
  const expected = rest[0]?.toLowerCase() ?? null;
  if ((!local && !origin) || (dirMode && !argv[1])) {
    console.error('usage: node scripts/verify-build.mjs <https://server> | --local | --dir <folder>, then optionally the expected fingerprint');
    return 2;
  }
  const read = reader(origin, dir);
  const manifest = JSON.parse((await read.manifest()).toString('utf8'));
  const hashes = manifest.hashes;
  if (!hashes || typeof hashes !== 'object') {
    console.error('verify-build: this build has no file hashes (built before they were added)');
    return 1;
  }
  const problems = [];
  let skippedMaps = 0;
  if (fingerprintOf(hashes) !== manifest.fingerprint) problems.push('the manifest\'s fingerprint does not match its own file hashes');
  const names = Object.keys(hashes).sort();
  for (let at = 0; at < names.length; at += 16) {
    await Promise.all(
      names.slice(at, at + 16).map(async (name) => {
        try {
          if (sha(await read.file(name)) !== hashes[name]) problems.push(`${name}: content differs from its hash`);
        } catch (error) {
          if (origin && name.endsWith('.map')) skippedMaps += 1;
          else problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    );
  }
  const unlisted = (manifest.files ?? []).filter((name) => !Object.hasOwn(hashes, name));
  if (unlisted.length) problems.push(`${unlisted.length} file(s) listed without a hash: ${unlisted.slice(0, 5).join(', ')}`);
  if (expected && manifest.fingerprint !== expected) problems.push(`fingerprint ${manifest.fingerprint} is not the expected ${expected}`);
  console.log(`build ${manifest.build}: ${names.length} files, fingerprint ${manifest.fingerprint}`);
  if (skippedMaps) console.log(`${skippedMaps} source map(s) not served publicly, skipped (never run by browsers)`);
  if (problems.length) {
    console.error(`verify-build: ${problems.length} problem(s):\n  ${problems.slice(0, 40).join('\n  ')}`);
    return 1;
  }
  console.log(expected ? 'every file matches, and the fingerprint is the expected one' : 'every file matches its hash');
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
