// The grants worker (docs/e2ee-api.md §2.3): while the account is open, ask
// GET /api/keys/grants every 60 seconds and on each 'keys' live event, then
//  - fill grants: wrap the current key for members waiting for it (their keys
//    checked first; people with an unaccepted key change are skipped);
//  - make epoch 1 in spaces that just became ready;
//  - make a new epoch in spaces that need rotating.
// One run at a time; a run asked for meanwhile runs once after it. Errors back
// off (2, 4, 8 … up to 15 minutes) until a run succeeds.
import { getGrants, serverCode, type GrantsAnswer } from './api';
import { stateSignal } from './account/session';
import { onKeysEvent } from './live';
import { forgetPeople } from './people';
import { knownSpaces, needsLegacySource, space } from './spaces';

export const GRANTS_POLL_MS = 60_000;
export const GRANTS_MAX_BACKOFF_MS = 15 * 60_000;
const EVENT_DEBOUNCE_MS = 1000;

let timer: ReturnType<typeof setTimeout> | undefined;
let soonTimer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | null = null;
let again = false;
let failures = 0;
let offEvents: (() => void) | null = null;
let active = false;

export interface GrantsReport {
  readonly filled: number;
  readonly made: number;
  readonly rotated: number;
  /** Spaces or members skipped, with why. */
  readonly skipped: readonly { readonly space: string; readonly why: string }[];
}

let lastReport: GrantsReport | null = null;

/** What the last run did (tests, debugging). */
export function lastGrantsReport(): GrantsReport | null {
  return lastReport;
}

async function work(answer: GrantsAnswer): Promise<GrantsReport> {
  let filled = 0;
  let made = 0;
  let rotated = 0;
  const skipped: { space: string; why: string }[] = [];
  const note = (where: string, error: unknown) => skipped.push({ space: where, why: serverCode(error) });
  for (const grant of answer.grants ?? []) {
    try {
      const untrusted = await space(grant.space).grant(grant.epoch, grant.members);
      filled += grant.members.length - untrusted.length;
      for (const member of untrusted) skipped.push({ space: grant.space, why: `key_change:${member}` });
    } catch (error) {
      note(grant.space, error);
    }
  }
  for (const ready of answer.ready ?? []) {
    if (needsLegacySource(ready.kind)) {
      skipped.push({ space: ready.space, why: 'legacy_hook' });
      continue;
    }
    try {
      if (await space(ready.space).ensure()) made += 1;
    } catch (error) {
      note(ready.space, error);
    }
  }
  for (const id of answer.rotate ?? []) {
    try {
      await space(id).rotate();
      rotated += 1;
    } catch (error) {
      note(id, error);
    }
  }
  return { filled, made, rotated, skipped };
}

function schedule(ms: number): void {
  clearTimeout(timer);
  if (!active) return;
  timer = setTimeout(() => void runGrants(), ms);
}

/** One run now (or once more after the one running). */
export function runGrants(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      if (stateSignal.value !== 'on') return;
      lastReport = await work(await getGrants());
      failures = 0;
    } catch {
      failures += 1;
    } finally {
      running = null;
      const wait = failures ? Math.min(GRANTS_MAX_BACKOFF_MS, GRANTS_POLL_MS * 2 ** Math.min(failures, 4)) : GRANTS_POLL_MS;
      if (again) {
        again = false;
        schedule(0);
      } else {
        schedule(wait);
      }
    }
  })();
  return running;
}

/** Start polling (the account opened on this device). */
export function startGrants(): void {
  if (active) return;
  active = true;
  offEvents = onKeysEvent(() => {
    forgetPeople();
    for (const handle of knownSpaces()) handle.stale();
    clearTimeout(soonTimer);
    soonTimer = setTimeout(() => void runGrants(), EVENT_DEBOUNCE_MS);
  });
  void runGrants();
}

export function stopGrants(): void {
  active = false;
  clearTimeout(timer);
  clearTimeout(soonTimer);
  offEvents?.();
  offEvents = null;
  failures = 0;
  again = false;
}
