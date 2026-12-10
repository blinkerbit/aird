// Keeps an out-of-office plan's rules in step with the clock from any Aird
// page: switched on when the absence starts, removed when it ends (rules have
// no dates; see away-state.ts). Renders nothing; mounted by MailAlwaysOn.
import { useEffect, useState } from 'preact/hooks';
import { useSetting } from '@shell';
import { AWAY_SETTING, MAX_TIMER_MS, needsSync, nextSwitch, type AwayPlans } from './away-state';

/** Wait before trying again after a failed switch (offline, server busy). */
const RETRY_MS = 5 * 60_000;

export function AwaySync({ account }: Readonly<{ account: string }>) {
  const [plans] = useSetting<AwayPlans | null>(AWAY_SETTING);
  const plan = plans?.[account];
  const [tick, setTick] = useState(0);
  const now = Date.now();
  const due = needsSync(plan, now);
  const next = nextSwitch(plan, now);
  const key = JSON.stringify(plan ?? null);

  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setTick((count) => count + 1), Math.min(Math.max(next - Date.now(), 0) + 1000, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [next, tick]);

  useEffect(() => {
    if (!due || !plan) return;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    import('./away')
      .then(({ syncAway }) => (live ? syncAway(account, plan) : undefined))
      .catch(() => {
        if (live) retry = setTimeout(() => setTick((count) => count + 1), RETRY_MS);
      });
    return () => {
      live = false;
      clearTimeout(retry);
    };
  }, [due, key, tick, account]);

  return null;
}
