// Work a page reload would lose: an upload or download running, a call, a
// peer-to-peer transfer. Whatever runs such work registers a check; the shell
// asks before it reloads by itself (a section's code from an older build is
// gone) or lets an updated service worker take over, and waits while any check
// says busy. Sections reach it through '@shell'.
//
//   const stop = registerBusy(() => transfers.hasActiveWork());
//   stop(); // when that work can no longer run (the engine went away)

/** True while a reload would lose work. */
export type BusyCheck = () => boolean;

const checks = new Set<{ readonly check: BusyCheck }>();

/** Hold automatic reloads while `check` says true. Returns the undo. */
export function registerBusy(check: BusyCheck): () => void {
  const entry = { check };
  checks.add(entry);
  return () => {
    checks.delete(entry);
  };
}

/** Whether any registered work would be lost by a reload now. A check that throws counts as idle. */
export function isBusy(): boolean {
  for (const { check } of checks) {
    try {
      if (check()) return true;
    } catch {
      // A broken check must not hold every update back for good.
    }
  }
  return false;
}
