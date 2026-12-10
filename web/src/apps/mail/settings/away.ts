// Applying an out-of-office plan (see away-state.ts): the server's reply
// (VacationResponse), the rules for a narrower audience and for the deputy,
// and the busy block in the calendar. Loaded when the person saves the page,
// turns it off from the banner, or a switch is due.
//
// While the absence lasts, the reply goes either from VacationResponse (to
// everyone) or from a rule limited by the sender's domain, never both. The
// rules run first, so another rule that stops processing can't skip them.
import { CAPABILITIES, getEngine } from '@engine';
import { localTimeZone, toISODate, toISOTime, zonedParts } from '@lib/time';
import { getSetting, setSetting, t } from '@shell';
import { activeClientScript, readRules, reorderRules } from '../data/rules';
import { EMPTY_ACTIONS, EMPTY_CONDITIONS, type MailRule, type RuleConditions } from '../query/rules';
import { AWAY_SETTING, isAwayNow, isOver, type Audience, type AwayPlan, type AwayPlans } from './away-state';
import { stalwartJmap } from '../data/stalwart';

export interface AwayDraft {
  readonly on: boolean;
  readonly from: string | null;
  readonly until: string | null;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly audience: Audience;
  readonly domain: string;
  readonly deputy: string;
  readonly blockCalendar: boolean;
}

export interface VacationFields {
  readonly isEnabled?: boolean;
  readonly fromDate?: string | null;
  readonly toDate?: string | null;
  readonly subject?: string | null;
  readonly textBody?: string | null;
  readonly htmlBody?: string | null;
}

/** A sender hears the reply at most once a week, as with VacationResponse. */
export const REPLY_DAYS = 7;

/** The page's starting point: the server's reply and the saved plan. */
export function awayDraft(record: VacationFields | null, plan: AwayPlan | undefined, domain: string): AwayDraft {
  const scoped = !!plan && plan.audience !== 'everyone';
  return {
    on: scoped ? plan.on : !!record?.isEnabled,
    from: record?.fromDate ?? plan?.from ?? null,
    until: record?.toDate ?? plan?.until ?? null,
    subject: record?.subject ?? '',
    text: record?.textBody ?? '',
    html: record?.htmlBody ?? '',
    audience: plan?.audience ?? 'everyone',
    domain: plan?.domain || domain,
    deputy: plan?.deputy ?? '',
    blockCalendar: plan?.blockCalendar ?? false,
  };
}

export function savedPlans(): AwayPlans {
  return getSetting<AwayPlans | null>(AWAY_SETTING) ?? {};
}

async function savePlan(account: string, plan: AwayPlan): Promise<void> {
  await setSetting(AWAY_SETTING, { ...savedPlans(), [account]: plan });
}

interface Made {
  readonly replyRule?: string;
  readonly forwardRule?: string;
  readonly event?: NonNullable<AwayPlan['event']>;
  readonly rulesOn: boolean;
}

/** A plan with no empty fields (the setting is JSON). */
function planOf(draft: AwayDraft, made: Made): AwayPlan {
  return {
    on: draft.on,
    from: draft.from,
    until: draft.until,
    audience: draft.audience,
    domain: draft.domain,
    deputy: draft.deputy,
    blockCalendar: draft.blockCalendar,
    rulesOn: made.rulesOn,
    ...(made.replyRule ? { replyRule: made.replyRule } : {}),
    ...(made.forwardRule ? { forwardRule: made.forwardRule } : {}),
    ...(made.event ? { event: made.event } : {}),
  };
}

// ── The server's reply ────────────────────────────────────────────────────────

async function writeVacation(account: string, id: string, draft: AwayDraft): Promise<void> {
  const change = getEngine().change({
    source: 'jmap',
    account,
    type: 'VacationResponse',
    update: {
      [id]: {
        isEnabled: draft.on && draft.audience === 'everyone',
        fromDate: draft.from,
        toDate: draft.until,
        subject: draft.subject.trim() || null,
        textBody: draft.text || null,
        htmlBody: draft.html || null,
      },
    },
    label: t('mail.vacation.saving'),
  });
  await change.done;
}

// ── Rules ─────────────────────────────────────────────────────────────────────

type RuleBody = Omit<MailRule, 'id'>;

export function replyRule(draft: AwayDraft, isEnabled: boolean): RuleBody {
  const colleagues = { '@type': 'From', operator: 'domain', values: { [draft.domain]: true } } as const;
  const conditions: RuleConditions = draft.audience === 'internal' ? { ...EMPTY_CONDITIONS, matchAll: { 0: colleagues } } : { ...EMPTY_CONDITIONS, matchNone: { 0: colleagues } };
  return {
    name: t(draft.audience === 'internal' ? 'mail.away.ruleInternal' : 'mail.away.ruleExternal'),
    isEnabled,
    position: 0,
    conditions,
    actions: { ...EMPTY_ACTIONS, reply: { subject: draft.subject.trim() || t('mail.away.defaultSubject'), textBody: draft.text, htmlBody: draft.html || null, days: REPLY_DAYS } },
  };
}

export function forwardRule(draft: AwayDraft, isEnabled: boolean): RuleBody {
  return {
    name: t('mail.away.ruleForward', { address: draft.deputy }),
    isEnabled,
    position: 0,
    conditions: EMPTY_CONDITIONS,
    actions: { ...EMPTY_ACTIONS, redirect: { addresses: { [draft.deputy]: true }, keepCopy: true } },
  };
}

type SetErrors = Readonly<Record<string, { type?: string; description?: string } | undefined>>;

function problemIn(errors: unknown): string | null {
  const first = Object.values((errors ?? {}) as SetErrors)[0];
  return first ? first.description || first.type || 'refused' : null;
}

/** Ids the server says are gone (fine: another tab, or the person, removed them). */
function gone(errors: unknown): Set<string> {
  return new Set(Object.entries((errors ?? {}) as SetErrors).flatMap(([id, error]) => (error?.type === 'notFound' ? [id] : [])));
}

/** The first refusal that isn't "already gone". */
function realProblem(errors: unknown): string | null {
  const missing = gone(errors);
  return problemIn(Object.fromEntries(Object.entries((errors ?? {}) as SetErrors).filter(([id]) => !missing.has(id))));
}

interface RuleIds {
  readonly replyRule?: string;
  readonly forwardRule?: string;
}

/** Thrown when a rule would have to be made while another app's filters run (making one would switch them off). */
export class OtherScriptError extends Error {
  constructor(readonly script: string) {
    super(`another app's filters run: ${script}`);
  }
}

/** A rule made in a step that then failed, so the plan still knows it. */
class RulesFailed extends Error {
  constructor(
    message: string,
    readonly made: RuleIds,
  ) {
    super(message);
  }
}

interface RuleChanges {
  readonly create: Record<string, RuleBody>;
  readonly update: Record<string, RuleBody>;
  readonly destroy: string[];
}

/** What to send for one of the plan's rules: make it, change it, or remove it. */
function changeRule(changes: RuleChanges, want: boolean, id: string | undefined, key: string, body: () => RuleBody): string | undefined {
  if (!want) {
    if (id) changes.destroy.push(id);
    return undefined;
  }
  if (id) changes.update[id] = body();
  else changes.create[key] = body();
  return id;
}

async function sendRuleChanges(account: string, changes: RuleChanges): Promise<{ created: Readonly<Record<string, { id: string } | undefined>>; problem: string | null }> {
  const { create, update, destroy } = changes;
  const args = { accountId: account, ...(Object.keys(create).length ? { create } : {}), ...(Object.keys(update).length ? { update } : {}), ...(destroy.length ? { destroy } : {}) };
  const [result] = await stalwartJmap([['x:MailRule/set', args]]);
  const created = (result?.created ?? {}) as Readonly<Record<string, { id: string } | undefined>>;
  return { created, problem: problemIn(result?.notCreated) ?? problemIn(result?.notUpdated) ?? realProblem(result?.notDestroyed) };
}

/** Put these rules first, so a rule above them that stops processing can't skip them. */
async function putFirst(account: string, ours: readonly string[]): Promise<void> {
  if (!ours.length) return;
  const ordered = await readRules(account);
  if (ordered.slice(0, ours.length).every((rule, index) => rule.id === ours[index])) return;
  await reorderRules(account, [...ours, ...ordered.map((rule) => rule.id).filter((id) => !ours.includes(id))]);
}

/** The draft needs a rule: a narrower audience, or a deputy, for an absence not over yet. */
function wantsRules(draft: AwayDraft, now: number): boolean {
  return draft.on && !isOver(draft, now) && ((draft.audience !== 'everyone' && !!draft.domain) || !!draft.deputy);
}

async function placeRules(account: string, draft: AwayDraft, previous: AwayPlan | undefined, now: number): Promise<RuleIds> {
  // No rule wanted and none made before: leave the rules alone (so the server's reply alone works without them too).
  if (!wantsRules(draft, now) && !previous?.replyRule && !previous?.forwardRule) return {};
  const active = isAwayNow(draft, now);
  const wanted = draft.on && !isOver(draft, now);
  const rules = await readRules(account);
  const known = (id: string | undefined) => (id && rules.some((rule) => rule.id === id) ? id : undefined);
  const changes: RuleChanges = { create: {}, update: {}, destroy: [] };
  let replyId = changeRule(changes, wanted && draft.audience !== 'everyone' && !!draft.domain, known(previous?.replyRule), 'reply', () => replyRule(draft, active));
  let forwardId = changeRule(changes, wanted && !!draft.deputy, known(previous?.forwardRule), 'forward', () => forwardRule(draft, active));
  if (Object.keys(changes.create).length || Object.keys(changes.update).length || changes.destroy.length) {
    const { created, problem } = await sendRuleChanges(account, changes);
    replyId ??= created.reply?.id;
    forwardId ??= created.forward?.id;
    if (problem) throw new RulesFailed(problem, { replyRule: replyId, forwardRule: forwardId });
  }
  await putFirst(account, [forwardId, replyId].filter((id): id is string => !!id));
  return { replyRule: replyId, forwardRule: forwardId };
}

// ── The calendar ──────────────────────────────────────────────────────────────

/** "PT2H30M" for an ISO 8601 duration. */
export function isoDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const parts = [hours ? `${hours}H` : '', rest ? `${rest}M` : ''];
  return `PT${parts.join('')}`;
}

/** When a block from one instant to another happens, in the device's zone (JSCalendar). */
export function eventTimes(from: number, until: number, timeZone = localTimeZone()): { start: string; timeZone: string; duration: string } {
  const { date, time } = zonedParts(from, timeZone);
  return { start: `${toISODate(date)}T${toISOTime(time)}:00`, timeZone, duration: isoDuration(until - from) };
}

/** A busy block in a calendar. */
export function busyEvent(calendarId: string, from: number, until: number, title: string, timeZone = localTimeZone()): Record<string, unknown> {
  return { '@type': 'Event', calendarIds: { [calendarId]: true }, title, ...eventTimes(from, until, timeZone), showWithoutTime: false, freeBusyStatus: 'busy' };
}

/** The person's calendar account, or null when the session has no calendars. */
export function calendarAccount(): string | null {
  return getEngine().session.value?.primaryAccounts[CAPABILITIES.calendars] ?? null;
}

async function defaultCalendar(account: string): Promise<string | null> {
  const [result] = await getEngine().jmap([['Calendar/get', { accountId: account, ids: null, properties: ['id', 'isDefault', 'myRights'] }]]);
  const list = (result?.list as readonly { id: string; isDefault?: boolean; myRights?: { mayAddItems?: boolean } }[] | undefined) ?? [];
  const writable = list.filter((calendar) => calendar.myRights?.mayAddItems !== false);
  return (writable.find((calendar) => calendar.isDefault) ?? writable[0])?.id ?? null;
}

const parsed = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/** The plan no longer wants its block: remove it, or end it now when it's under way. */
async function endEvent(old: NonNullable<AwayPlan['event']>, previous: AwayPlan | undefined, now: number): Promise<void> {
  const started = parsed(previous?.from);
  const ended = parsed(previous?.until);
  if (ended <= now) return; // in the past: it happened
  const update = started < now ? { [old.id]: { duration: isoDuration(now - started) } } : null;
  await getEngine().jmap([['CalendarEvent/set', update ? { accountId: old.account, update } : { accountId: old.account, destroy: [old.id] }]]);
}

async function createEvent(from: number, until: number, title: string): Promise<NonNullable<AwayPlan['event']>> {
  const account = calendarAccount();
  const calendar = account ? await defaultCalendar(account) : null;
  if (!account || !calendar) throw new Error('no calendar');
  const [result] = await getEngine().jmap([['CalendarEvent/set', { accountId: account, create: { away: busyEvent(calendar, from, until, title) } }]]);
  const id = (result?.created as Readonly<Record<string, { id: string } | undefined>> | undefined)?.away?.id;
  if (!id) throw new Error(problemIn(result?.notCreated) ?? 'refused');
  return { account, id };
}

async function placeEvent(draft: AwayDraft, previous: AwayPlan | undefined, now: number): Promise<AwayPlan['event']> {
  const old = previous?.event;
  const from = parsed(draft.from);
  const until = parsed(draft.until);
  const times = Number.isFinite(from) && Number.isFinite(until) && until > from;
  if (!draft.on || !draft.blockCalendar || !times) {
    if (old) await endEvent(old, previous, now);
    return undefined;
  }
  const title = t('mail.away.eventTitle');
  if (old) {
    const change = { title, ...eventTimes(from, until), freeBusyStatus: 'busy' };
    const [result] = await getEngine().jmap([['CalendarEvent/set', { accountId: old.account, update: { [old.id]: change } }]]);
    if (!(result?.notUpdated as SetErrors | undefined)?.[old.id]) return old;
  }
  return createEvent(from, until, title);
}

// ── Putting it together ───────────────────────────────────────────────────────

export interface Applied {
  readonly plan: AwayPlan;
  /** The calendar couldn't be changed (everything else was). */
  readonly calendarFailed: boolean;
}

/**
 * Make the server match the draft: the reply, the rules (on now or not), and
 * the calendar block. The plan, with what it made, is saved even when a step
 * fails part way, so nothing made is forgotten.
 */
export async function applyAway(account: string, vacationId: string, draft: AwayDraft, previous: AwayPlan | undefined, now = Date.now()): Promise<Applied> {
  const active = isAwayNow(draft, now);
  // While another app's filters run, the rules wouldn't run, and making one would switch those filters off: change nothing.
  if (wantsRules(draft, now)) {
    const other = await activeClientScript(account);
    if (other) throw new OtherScriptError(other.name);
  }
  await writeVacation(account, vacationId, draft);
  let rules: RuleIds = {};
  try {
    rules = await placeRules(account, draft, previous, now);
  } catch (error) {
    const made: RuleIds = error instanceof RulesFailed ? error.made : { replyRule: previous?.replyRule, forwardRule: previous?.forwardRule };
    await savePlan(account, planOf(draft, { ...made, event: previous?.event, rulesOn: active }));
    throw error;
  }
  let event: AwayPlan['event'];
  let calendarFailed = false;
  try {
    event = await placeEvent(draft, previous, now);
  } catch {
    event = previous?.event;
    calendarFailed = draft.on && draft.blockCalendar;
  }
  const plan = planOf(draft, { ...rules, event, rulesOn: active && !!(rules.replyRule || rules.forwardRule) });
  await savePlan(account, plan);
  return { plan, calendarFailed };
}

/**
 * Switch the plan's rules on or off for the clock, or remove them once the
 * absence is over. Run from any Aird page (AwaySync), so more than one tab may
 * do it at once: rules already gone are fine.
 */
export async function syncAway(account: string, plan: AwayPlan, now = Date.now()): Promise<AwayPlan> {
  const ids = [plan.replyRule, plan.forwardRule].filter((id): id is string => !!id);
  const { replyRule, forwardRule, ...rest } = plan;
  let next: AwayPlan;
  if (isOver(plan, now)) {
    const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, destroy: ids }]]);
    const problem = realProblem(result?.notDestroyed);
    if (problem) throw new Error(problem);
    next = { ...rest, on: false, rulesOn: false };
  } else {
    const on = isAwayNow(plan, now);
    const update = Object.fromEntries(ids.map((id) => [id, { isEnabled: on }]));
    const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, update }]]);
    const problem = realProblem(result?.notUpdated);
    if (problem) throw new Error(problem);
    const missing = gone(result?.notUpdated);
    next = { ...rest, rulesOn: on, ...(replyRule && !missing.has(replyRule) ? { replyRule } : {}), ...(forwardRule && !missing.has(forwardRule) ? { forwardRule } : {}) };
  }
  await savePlan(account, next);
  await readRules(account).catch(() => undefined);
  return next;
}

/**
 * Turn the absence off now (the banner's button): the server's reply, the
 * rules and the rest of the calendar block. Returns how to put it back.
 */
export async function turnOffAway(account: string, vacationId: string, record: VacationFields | null, plan: AwayPlan | undefined, domain: string, now = Date.now()): Promise<() => Promise<void>> {
  const before = awayDraft(record, plan, domain);
  const was = { ...before, on: true };
  const off = await applyAway(account, vacationId, { ...before, on: false }, plan, now);
  return async () => {
    await applyAway(account, vacationId, was, off.plan);
  };
}
