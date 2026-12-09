// Put this checkout's staging data back between runs.
//
//   reseed()               add whatever seeded data is missing (seconds; keeps test leftovers)
//   reseed({ reset: true }) wipe this checkout's Aird data and mailboxes, then seed (~10 s)
//
// Both act on this checkout's kit only; other worktrees and the shared Stalwart's
// other domains are untouched. Call it from a global setup or a beforeAll, never
// from parallel workers (the kit takes a lock, so a second call just waits).
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { checkoutRoot } from './kit';

export function reseed({ reset = false }: { reset?: boolean } = {}): void {
  const script = path.join(checkoutRoot, 'scripts', 'staging', 'seed.sh');
  execFileSync('nice', ['-n', '10', script, checkoutRoot, ...(reset ? ['--reset'] : [])], {
    cwd: checkoutRoot,
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: 5 * 60_000,
  });
}
