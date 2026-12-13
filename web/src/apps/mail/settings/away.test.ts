// Out of office beyond the server's reply, against the in-memory JMAP server:
// the reply to only some people and the deputy as mail rules switched with
// the absence, and the busy block in the calendar.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import type { FakeJmap } from '@engine/testing';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { startTestEngine } from '@engine/testing';
import { StalwartJmap } from '../data/stalwart.testing';
import { getSetting, setSetting } from '@shell';
import { loadSession } from '../data/accounts';
import { AWAY_SETTING, awayNow, domainOf, isAwayNow, needsSync, nextChange, nextSwitch, type AwayPlan, type AwayPlans } from './away-state';
import { applyAway, awayDraft, isoDuration, OtherScriptError, syncAway, turnOffAway, type AwayDraft, type VacationFields } from './away';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 10, 9, 0);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const PLAN: AwayPlan = { on: true, from: iso(NOW - HOUR), until: iso(NOW + 48 * HOUR), audience: 'internal', domain: 'example.com', deputy: '', blockCalendar: false };

describe('the plan and the clock', () => {
  it('is away inside the window only, and only when on', () => {
    expect(isAwayNow(PLAN, NOW)).toBe(true);
    expect(isAwayNow(PLAN, NOW - 2 * HOUR)).toBe(false);
    expect(isAwayNow(PLAN, NOW + 48 * HOUR)).toBe(false);
    expect(isAwayNow({ ...PLAN, on: false }, NOW)).toBe(false);
    expect(isAwayNow({ ...PLAN, from: null, until: null }, NOW)).toBe(true);
  });

  it('knows the next start or end, and when the rules are out of step', () => {
    expect(nextSwitch(PLAN, NOW - 2 * HOUR)).toBe(NOW - HOUR);
    expect(nextSwitch(PLAN, NOW)).toBe(NOW + 48 * HOUR);
    expect(nextSwitch(PLAN, NOW + 49 * HOUR)).toBeNull();
    expect(needsSync({ ...PLAN, replyRule: 'r1', rulesOn: false }, NOW)).toBe(true);
    expect(needsSync({ ...PLAN, replyRule: 'r1', rulesOn: true }, NOW)).toBe(false);
    expect(needsSync({ ...PLAN, replyRule: 'r1', rulesOn: true }, NOW + 49 * HOUR)).toBe(true);
    expect(needsSync({ ...PLAN, rulesOn: false }, NOW)).toBe(false);
  });

  it('shows the banner for the server reply set anywhere, or for the plan', () => {
    const record = { isEnabled: true, fromDate: null, toDate: iso(NOW + HOUR) };
    expect(awayNow(record, undefined, NOW)).toEqual({ until: iso(NOW + HOUR) });
    expect(awayNow({ ...record, isEnabled: false }, undefined, NOW)).toBeNull();
    expect(awayNow(null, { ...PLAN, replyRule: 'r1' }, NOW)).toEqual({ until: PLAN.until });
    expect(awayNow(null, PLAN, NOW)).toBeNull();
    expect(nextChange(record, { ...PLAN, replyRule: 'r1' }, NOW)).toBe(NOW + HOUR);
  });

  it('reads the domain from an address', () => {
    expect(domainOf('Ana@Example.COM')).toBe('example.com');
    expect(domainOf('nobody')).toBe('');
    expect(domainOf(null)).toBe('');
    expect(isoDuration(150 * 60_000)).toBe('PT2H30M');
    expect(isoDuration(48 * HOUR)).toBe('PT48H');
    expect(isoDuration(1000)).toBe('PT1M');
  });
});

describe('applying a plan', () => {
  let fake: FakeJmap;

  beforeEach(async () => {
    fake = new StalwartJmap({ username: 'ana' });
    fake.put('VacationResponse', [{ id: 'singleton', isEnabled: false, fromDate: null, toDate: null, subject: null, textBody: null, htmlBody: null }]);
    fake.put('x:MailRule', [{ id: 'mine', name: 'Newsletters', isEnabled: true, position: 0, conditions: { matchAll: {}, matchAny: {}, matchNone: {} }, actions: { stopProcessing: true } }]);
    fake.put('Calendar', [{ id: 'cal1', name: 'Personal', isDefault: true, myRights: { mayAddItems: true } }]);
    startTestEngine({ server: fake });
    await loadSession();
    await setSetting(AWAY_SETTING, {});
  });

  afterEach(() => stopEngine());

  const draft = (part: Partial<AwayDraft> = {}): AwayDraft => ({
    ...awayDraft(null, undefined, 'example.com'),
    on: true,
    from: PLAN.from,
    until: PLAN.until,
    subject: 'Away',
    text: 'Back on Monday.',
    html: '<p>Back on Monday.</p>',
    audience: 'internal',
    deputy: 'deputy@example.com',
    blockCalendar: true,
    ...part,
  });
  const rules = () => fake.all('x:MailRule').toSorted((a, b) => Number(a.position) - Number(b.position));
  const plans = () => getSetting<AwayPlans>(AWAY_SETTING);

  it('replies to colleagues only, sends new mail to the deputy, and blocks the calendar', async () => {
    const { plan, calendarFailed } = await applyAway(fake.accountId, 'singleton', draft(), undefined, NOW);
    expect(calendarFailed).toBe(false);
    // The server's own reply stays off: it would answer everyone.
    expect(fake.get('VacationResponse', 'singleton')).toMatchObject({ isEnabled: false, subject: 'Away', textBody: 'Back on Monday.', fromDate: PLAN.from, toDate: PLAN.until });
    // The away rules run first, on now.
    expect(rules().map((rule) => [rule.id === 'mine' ? 'mine' : rule.name, rule.isEnabled])).toEqual([
      ['Out of office: send to deputy@example.com', true],
      ['Out of office: reply to colleagues', true],
      ['mine', true],
    ]);
    const [forward, reply] = rules();
    expect(forward?.actions).toMatchObject({ redirect: { addresses: { 'deputy@example.com': true }, keepCopy: true } });
    expect(reply?.conditions).toEqual({ matchAll: { 0: { '@type': 'From', operator: 'domain', values: { 'example.com': true } } }, matchAny: {}, matchNone: {} });
    expect(reply?.actions).toMatchObject({ reply: { subject: 'Away', textBody: 'Back on Monday.', htmlBody: '<p>Back on Monday.</p>', days: 7 } });
    const [event] = fake.all('CalendarEvent');
    expect(event).toMatchObject({ calendarIds: { cal1: true }, title: 'Out of office', freeBusyStatus: 'busy', duration: 'PT49H' });
    expect(plan).toMatchObject({ on: true, audience: 'internal', rulesOn: true, replyRule: reply?.id, forwardRule: forward?.id, event: { account: fake.accountId, id: event?.id } });
    expect(plans()[fake.accountId]).toEqual(plan);
  });

  it('replies to people outside with "match none", and to everyone through the server reply alone', async () => {
    const { plan } = await applyAway(fake.accountId, 'singleton', draft({ audience: 'external', deputy: '', blockCalendar: false }), undefined, NOW);
    expect(rules()[0]?.conditions).toMatchObject({ matchNone: { 0: { values: { 'example.com': true } } } });
    const back = await applyAway(fake.accountId, 'singleton', draft({ audience: 'everyone', deputy: '', blockCalendar: false }), plan, NOW);
    expect(fake.get('VacationResponse', 'singleton')).toMatchObject({ isEnabled: true });
    expect(rules().map((rule) => rule.id)).toEqual(['mine']);
    expect(back.plan).not.toHaveProperty('replyRule');
  });

  it('makes the rules switched off for a later absence, then switches them on at the start and removes them at the end', async () => {
    const later = draft({ from: iso(NOW + HOUR), until: iso(NOW + 3 * HOUR), blockCalendar: false });
    const { plan } = await applyAway(fake.accountId, 'singleton', later, undefined, NOW);
    expect(rules().filter((rule) => rule.id !== 'mine').map((rule) => rule.isEnabled)).toEqual([false, false]);
    expect(needsSync(plan, NOW)).toBe(false);
    expect(needsSync(plan, NOW + 2 * HOUR)).toBe(true);
    const started = await syncAway(fake.accountId, plan, NOW + 2 * HOUR);
    expect(rules().filter((rule) => rule.id !== 'mine').map((rule) => rule.isEnabled)).toEqual([true, true]);
    expect(started.rulesOn).toBe(true);
    const ended = await syncAway(fake.accountId, started, NOW + 4 * HOUR);
    expect(rules().map((rule) => rule.id)).toEqual(['mine']);
    expect(ended).toMatchObject({ on: false, rulesOn: false });
    expect(ended).not.toHaveProperty('replyRule');
    expect(plans()[fake.accountId]).toEqual(ended);
  });

  it('copes with a rule someone already removed', async () => {
    const { plan } = await applyAway(fake.accountId, 'singleton', draft({ blockCalendar: false, from: iso(NOW + HOUR) }), undefined, NOW);
    fake.remove('x:MailRule', [plan.forwardRule ?? '']);
    const next = await syncAway(fake.accountId, plan, NOW + 2 * HOUR);
    expect(next.forwardRule).toBeUndefined();
    expect(next.replyRule).toBe(plan.replyRule);
  });

  it('turns everything off from the banner, ending the calendar block now, and puts it back on Undo', async () => {
    const { plan } = await applyAway(fake.accountId, 'singleton', draft(), undefined, NOW);
    const record = (fake.get('VacationResponse', 'singleton') ?? null) as VacationFields | null;
    const undo = await turnOffAway(fake.accountId, 'singleton', record, plan, 'example.com', NOW + 30 * 60_000);
    expect(rules().map((rule) => rule.id)).toEqual(['mine']);
    const [event] = fake.all('CalendarEvent');
    // Under way since an hour before NOW: it now ends when it was turned off.
    expect(event?.duration).toBe('PT1H30M');
    expect(plans()[fake.accountId]).toMatchObject({ on: false });
    // Undo works at the time it is pressed: pin that to just after turning off,
    // or the absence (which ends two days after NOW) would already be over.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 31 * 60_000);
    try {
      await undo();
    } finally {
      vi.useRealTimers();
    }
    expect(rules()).toHaveLength(3);
    expect(plans()[fake.accountId]).toMatchObject({ on: true, audience: 'internal', deputy: 'deputy@example.com' });
  });

  it("changes nothing while another app's filters run instead of the rules", async () => {
    fake.put('SieveScript', [{ id: 's1', name: 'bulwark', blobId: 'b1', isActive: true }]);
    await expect(applyAway(fake.accountId, 'singleton', draft(), undefined, NOW)).rejects.toBeInstanceOf(OtherScriptError);
    expect(rules().map((rule) => rule.id)).toEqual(['mine']);
    expect(fake.get('VacationResponse', 'singleton')).toMatchObject({ subject: null });
    // Replying to everyone needs no rule, so it still works.
    await applyAway(fake.accountId, 'singleton', draft({ audience: 'everyone', deputy: '', blockCalendar: false }), undefined, NOW);
    expect(fake.get('VacationResponse', 'singleton')).toMatchObject({ isEnabled: true, subject: 'Away' });
  });
});
