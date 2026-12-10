// Out of office beyond the server's own reply: who gets the reply (everyone,
// colleagues only, or people outside only), a deputy who gets new mail while
// the person is away, and a busy block in their calendar.
//
// The server's VacationResponse replies to everyone between its dates by
// itself. A narrower audience and the forward are mail rules (x:MailRule),
// and a rule has no dates, so the app switches those rules on at the start
// and removes them at the end, from any Aird page open in a browser
// (AwaySync). The plan, with the ids of what it made, is the account setting
// `mail.away`. Pure and small: the always-on code and the banner import it.

export type Audience = 'everyone' | 'internal' | 'external';

export interface AwayPlan {
  /** The switch, as the person left it. */
  readonly on: boolean;
  /** UTC ISO instants, or null for "now" and "until I switch it off". */
  readonly from: string | null;
  readonly until: string | null;
  readonly audience: Audience;
  /** The colleagues' domain when the plan was saved (from the person's address). */
  readonly domain: string;
  /** Who gets new mail while away ('' for nobody). */
  readonly deputy: string;
  readonly blockCalendar: boolean;
  /** What the app made for the plan. */
  readonly replyRule?: string;
  readonly forwardRule?: string;
  readonly event?: { readonly account: string; readonly id: string };
  /** Whether the rules were last switched on. */
  readonly rulesOn?: boolean;
}

export type AwayPlans = Readonly<Record<string, AwayPlan>>;

export const AWAY_SETTING = 'mail.away';

/** Longest wait a browser timer takes (about 24.8 days). */
export const MAX_TIMER_MS = 2_147_483_647;

const instant = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/** Whether a plan (or a VacationResponse-like record) is in its window now. */
export function inWindow(from: string | null | undefined, until: string | null | undefined, now: number): boolean {
  const start = instant(from);
  const end = instant(until);
  return (start === null || now >= start) && (end === null || now < end);
}

export function isAwayNow(plan: Pick<AwayPlan, 'on' | 'from' | 'until'> | null | undefined, now: number): boolean {
  return !!plan?.on && inWindow(plan.from, plan.until, now);
}

/** The absence is over (it had an end, and that has passed). */
export function isOver(plan: Pick<AwayPlan, 'until'>, now: number): boolean {
  const end = instant(plan.until);
  return end !== null && now >= end;
}

/** When the plan next starts or ends, or null when nothing more changes by itself. */
export function nextSwitch(plan: Pick<AwayPlan, 'on' | 'from' | 'until'> | null | undefined, now: number): number | null {
  if (!plan?.on) return null;
  const times = [instant(plan.from), instant(plan.until)].filter((ms): ms is number => ms !== null && ms > now);
  return times.length ? Math.min(...times) : null;
}

/** The plan has rules and they're out of step with the clock. */
export function needsSync(plan: AwayPlan | null | undefined, now: number): boolean {
  if (!plan || (!plan.replyRule && !plan.forwardRule)) return false;
  if (isOver(plan, now)) return true;
  return (plan.rulesOn ?? false) !== isAwayNow(plan, now);
}

/** The domain of an address, lower case ('' when there is none). */
export function domainOf(address: string | null | undefined): string {
  const at = address?.lastIndexOf('@') ?? -1;
  return at > 0 && address ? address.slice(at + 1).trim().toLowerCase() : '';
}

export interface VacationLike {
  readonly isEnabled?: boolean;
  readonly fromDate?: string | null;
  readonly toDate?: string | null;
}

/** What the banner shows: away now, and until when (null: no end set). */
export function awayNow(record: VacationLike | null, plan: AwayPlan | null | undefined, now: number): { readonly until: string | null } | null {
  if (record?.isEnabled && inWindow(record.fromDate, record.toDate, now)) return { until: record.toDate ?? null };
  if (plan && isAwayNow(plan, now) && (plan.replyRule || plan.forwardRule)) return { until: plan.until };
  return null;
}

/** The next time the banner's answer can change by the clock alone. */
export function nextChange(record: VacationLike | null, plan: AwayPlan | null | undefined, now: number): number | null {
  const times = [record?.isEnabled ? nextSwitch({ on: true, from: record.fromDate ?? null, until: record.toDate ?? null }, now) : null, nextSwitch(plan, now)].filter(
    (ms): ms is number => ms !== null,
  );
  return times.length ? Math.min(...times) : null;
}
