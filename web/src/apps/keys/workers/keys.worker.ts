// The e2ee worker: Argon2id (passphrases, the emailed kit's code) and batches
// of key wraps, off the page, so a 64 MiB Argon2 never freezes scrolling or
// typing (docs/build-notes/e2ee-built-B.md "Worker"). lib/e2ee holds the work; the build
// only bundles section workers, so its entry lives here. apps/keys/AlwaysOn
// hands its URL to lib/e2ee (configureE2EE({ worker })); without one, or if it
// doesn't answer within 5 s, the same work runs on the page.
import { startE2EEWorker } from '@lib/e2ee/worker';

startE2EEWorker();
