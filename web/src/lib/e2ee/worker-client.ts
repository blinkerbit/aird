// The page's side of the e2ee worker: the configured worker through comlink,
// or the same functions in this thread when there is none or it won't start.
import { wrap as comlinkWrap, type Remote } from 'comlink';
import { e2eeWorker } from './config';
import type { HeavyApi } from './heavy';

let current: Promise<HeavyApi | Remote<HeavyApi>> | null = null;
let worker: Worker | null = null;

const PING_MS = 5000;

async function local(): Promise<HeavyApi> {
  const { heavyApi } = await import('./heavy');
  return heavyApi;
}

async function start(): Promise<HeavyApi | Remote<HeavyApi>> {
  const make = e2eeWorker();
  if (!make || typeof Worker === 'undefined') return local();
  try {
    worker = make();
    const remote = comlinkWrap<HeavyApi>(worker);
    const answered = await Promise.race([remote.ping(), new Promise<null>((resolve) => setTimeout(() => resolve(null), PING_MS))]);
    if (answered === 'pong') return remote;
  } catch {
    // fall through to the page
  }
  worker?.terminate();
  worker = null;
  return local();
}

/** The slow jobs, in the worker when there is one. */
export function heavy(): Promise<HeavyApi | Remote<HeavyApi>> {
  current ??= start();
  return current;
}

/** Sign-out: end the worker. */
export function stopHeavy(): void {
  worker?.terminate();
  worker = null;
  current = null;
}
