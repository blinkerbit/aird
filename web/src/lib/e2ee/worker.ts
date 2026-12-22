// The e2ee worker body (docs/e2ee-api.md §2): Argon2id and batches of X-Wing
// wraps, off the page. The build only bundles section workers, so the keys
// section's web/src/apps/keys/workers/keys.worker.ts holds one call:
//
//   import { startE2EEWorker } from '@lib/e2ee/worker';
//   startE2EEWorker();
//
// and the shell hands lib/e2ee its URL (configureE2EE({ worker })).
import { expose } from 'comlink';
import { heavyApi } from './heavy';

export function startE2EEWorker(): void {
  expose(heavyApi);
}
