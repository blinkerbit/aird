// What the Planner adds around a poll's ballot: once it is decided, the
// result (a ranked poll's counting rounds too), "Create event" for a time
// poll (its organizer: at the winning slot, or at a slot they pick when
// nobody voted or it's a tie) and "Make a task" from the result; while it is
// open, "Remind" for its organizer (once an hour, data/remind.ts) and, on a
// ranked poll, the count so far ("If it closed now: …").
import { useEffect, useState } from 'preact/hooks';
import { actionContext, ensureAction } from '@actions';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { RadioGroup } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import type { PollEventReply } from '@shell/parts/planner';
import { pollEvent } from '@shell/parts/planner';
import { formatInstant, formatLocale } from '@lib/time';
import { navigate, t } from '@shell';
import type { PollRecord, PollResult } from '../data/model';
import { clearWinner, liveLeader, optionText, slotOf, winnerOf } from '../data/model';
import { nextRemind, remind, RemindTooSoon } from '../data/remind';
import { isSealedPoll } from '../data/store';

/** The words a task made from the poll starts with: the question, and the winner when there is one. */
export function taskText(poll: PollRecord, locale?: string): string {
  const winner = winnerOf(poll);
  return winner ? t('polls.outcome.taskText', { question: poll.question, answer: optionText(winner, locale) }) : poll.question;
}

/** Hands the text to the Planner's "add a task" (planner.add-task); says so when it isn't here. */
async function makeTask(text: string): Promise<void> {
  const action = await ensureAction('planner.add-task');
  if (!action) {
    toast({ message: t('polls.outcome.noPlanner'), tone: 'error' });
    throw new Error('polls: planner.add-task is not available');
  }
  await action.run({ ...actionContext.peek(), selection: [{ kind: 'lists.item', id: '', title: text }] });
}

function eventFailure(error: unknown): string {
  if (isEngineError(error)) {
    if (error.code === 'offline') return t('polls.error.offline');
    if (error.status === 502) return t('polls.outcome.calendarDown');
    if (error.reason === 'no_mailbox') return t('polls.outcome.noMailbox');
    if (error.status === 409) return t('polls.outcome.stillOpen');
    if (error.status === 422 && error.message === 'optionId') return t('polls.outcome.badSlot');
  }
  return t('polls.outcome.eventFailed');
}

function eventBody(sealed: boolean, picked: boolean): string {
  if (picked) return sealed ? t('polls.outcome.eventPlain') : t('polls.outcome.eventBody');
  return sealed ? t('polls.outcome.eventPlainAll') : t('polls.outcome.eventBodyAll');
}

/** What the server said once the event is there: made now, or the one the poll already had (one per poll). */
function eventDone(poll: PollRecord, reply: PollEventReply, picked: boolean): string {
  if (reply.again) {
    const at = poll.options.find((option) => option.id === reply.optionId);
    return t('polls.outcome.eventAgain', { when: at ? optionText(at, formatLocale()) : t('polls.outcome.removed') });
  }
  return picked ? t('polls.outcome.eventMade') : t('polls.outcome.eventMadeAll');
}

/**
 * "Create event" at a slot: asks for the title (plain: calendars aren't
 * end-to-end), then makes it in your calendar. `picked`: someone voted for
 * the slot (they are invited); otherwise everyone the poll was for is.
 */
async function createEvent(poll: PollRecord, optionId: string, picked = true): Promise<void> {
  const sealed = isSealedPoll(poll.id);
  const title = await promptDialog({
    title: t('polls.outcome.eventTitle'),
    label: t('polls.outcome.eventName'),
    body: eventBody(sealed, picked),
    value: poll.question,
    confirmLabel: t('polls.outcome.event'),
    validate: (text) => (text.trim() ? null : t('polls.outcome.eventNeedsName')),
  });
  if (title === null) return;
  try {
    const reply = await pollEvent(poll.id, optionId, title.trim());
    toast({ message: eventDone(poll, reply, picked), tone: 'success', action: { label: t('polls.outcome.openCalendar'), run: () => navigate('/calendar') } });
  } catch (error) {
    toast({ message: eventFailure(error), tone: 'error' });
    throw error;
  }
}

/** A ranked poll's counting, round by round, under `summary` (opens on a click). */
function Rounds({ poll, rounds, summary, note }: Readonly<{ poll: PollRecord; rounds: PollResult['rounds']; summary: string; note?: string }>) {
  if (poll.kind !== 'ranked' || rounds.length < 1) return null;
  const locale = formatLocale();
  const labelOf = (id: string) => {
    const option = poll.options.find((entry) => entry.id === id);
    return option ? optionText(option, locale) : t('polls.outcome.removed');
  };
  return (
    <details class="polls-rounds">
      <summary>{summary}</summary>
      <ol class="polls-round-list">
        {rounds.map((round, index) => {
          const counts = Object.entries(round.counts).sort((a, b) => b[1] - a[1]);
          return (
            <li key={index} class="polls-round">
              <span class="polls-round-name">{t('polls.outcome.round', { n: index + 1 })}</span>
              <span class="polls-round-counts">{counts.map(([id, votes]) => t('polls.outcome.roundCount', { label: labelOf(id), count: votes })).join(' · ')}</span>
              {round.out ? <span class="polls-round-out">{t('polls.outcome.out', { label: labelOf(round.out) })}</span> : null}
            </li>
          );
        })}
      </ol>
      {note ? <p class="polls-rounds-note">{note}</p> : null}
    </details>
  );
}

/** An open ranked poll's count so far: "If it closed now: Lisbon · 2 rounds", the rounds under it. Nothing before the first vote. */
export function LiveCount({ poll }: Readonly<{ poll: PollRecord }>) {
  const leader = liveLeader(poll);
  if (!leader) return null;
  const summary = t('polls.live.summary', { answer: optionText(leader.option, formatLocale()), count: leader.rounds.length });
  return (
    <section class="polls-live" aria-label={t('polls.live.label')}>
      <Rounds poll={poll} rounds={leader.rounds} summary={summary} note={t('polls.live.note')} />
    </section>
  );
}

/** A time poll that closed with no votes or a tie: its organizer picks the slot, then creates the event. */
function SlotPick({ poll }: Readonly<{ poll: PollRecord }>) {
  const [picked, setPicked] = useState('');
  const [error, setError] = useState<string | null>(null);
  const slots = poll.options.filter((option) => slotOf(option) !== null);
  if (!slots.length) return null;
  const locale = formatLocale();
  const counts = poll.result?.rounds[0]?.counts ?? {};
  const voted = Object.values(counts).some((votes) => votes > 0);
  const run = async () => {
    if (!slots.some((option) => option.id === picked)) {
      setError(t('polls.outcome.pickFirst'));
      throw new Error('polls: no time picked');
    }
    setError(null);
    await createEvent(poll, picked, (counts[picked] ?? 0) > 0);
  };
  return (
    <div class="polls-event-pick">
      <RadioGroup
        label={voted ? t('polls.outcome.pickTie') : t('polls.outcome.pickNone')}
        value={picked}
        onChange={(id) => {
          setPicked(id);
          setError(null);
        }}
        options={slots.map((option) => ({ value: option.id, label: optionText(option, locale), description: t('polls.option.count', { count: counts[option.id] ?? 0 }) }))}
      />
      {error ? (
        <p class="polls-event-error" role="alert">
          {error}
        </p>
      ) : null}
      <div>
        <Button size="sm" variant="primary" icon="calendar-days" onClick={run}>
          {t('polls.outcome.event')}
        </Button>
      </div>
    </div>
  );
}

/** The decision: the winner (or that nobody voted), how it was counted, and what to do with it. */
export function Outcome({ poll }: Readonly<{ poll: PollRecord }>) {
  if (!poll.decided) return null;
  const locale = formatLocale();
  const winner = winnerOf(poll);
  const decidedAt = poll.result?.decidedAt ? Date.parse(poll.result.decidedAt) : NaN;
  const timeOwner = poll.kind === 'time' && poll.mine;
  // A clear winner: "Create event" at it. No votes, or a tie: the organizer picks the slot.
  const best = timeOwner ? clearWinner(poll) : null;
  const eventAt = best && slotOf(best) ? best : null;
  const rounds = poll.result?.rounds ?? [];
  return (
    <section class="polls-outcome" aria-label={t('polls.outcome.label')} data-winner={winner ? '' : undefined}>
      <p class="polls-outcome-head">
        <Icon name="flag" size={18} />
        <span>
          <strong>{winner ? t('polls.outcome.winner', { answer: optionText(winner, locale) }) : t('polls.outcome.none')}</strong>
          {Number.isFinite(decidedAt) ? <span class="polls-outcome-when"> · {t('polls.outcome.decidedAt', { when: formatInstant(decidedAt, { dateStyle: 'medium', timeStyle: 'short' }, undefined, locale) })}</span> : null}
        </span>
      </p>
      <Rounds poll={poll} rounds={rounds} summary={t('polls.outcome.rounds', { count: rounds.length })} />
      {timeOwner && !eventAt ? <SlotPick poll={poll} /> : null}
      <div class="polls-outcome-actions">
        {eventAt ? (
          <Button size="sm" variant="primary" icon="calendar-days" onClick={() => createEvent(poll, eventAt.id)}>
            {t('polls.outcome.event')}
          </Button>
        ) : null}
        <Button size="sm" variant="secondary" icon="list-checks" onClick={() => makeTask(taskText(poll, locale))}>
          {t('polls.outcome.task')}
        </Button>
      </div>
    </section>
  );
}

/** "Remind": the organizer asks the people who haven't voted; off for an hour after. */
export function RemindButton({ poll }: Readonly<{ poll: PollRecord }>) {
  const [until, setUntil] = useState<number | null>(() => nextRemind(poll.id));
  const [now, setNow] = useState(Date.now);
  // Back on when the hour is up.
  useEffect(() => {
    if (until === null || until <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(until - now + 50, 2_000_000_000));
    return () => clearTimeout(timer);
  }, [until, now]);
  const waiting = until !== null && until > now;
  const run = async () => {
    try {
      const sent = await remind(poll.id);
      setUntil(nextRemind(poll.id));
      toast({ message: sent ? t('polls.remind.sent', { count: sent }) : t('polls.remind.nobody'), tone: 'success' });
    } catch (error) {
      if (error instanceof RemindTooSoon) setUntil(error.at);
      toast({ message: error instanceof RemindTooSoon ? t('polls.remind.tooSoon') : t('polls.remind.failed'), tone: 'error' });
      throw error;
    }
  };
  const again = until === null ? '' : formatInstant(until, { hour: 'numeric', minute: '2-digit' }, undefined, formatLocale());
  return (
    <Button size="sm" variant="secondary" icon="bell" disabled={waiting} title={waiting ? t('polls.remind.again', { when: again }) : t('polls.remind.hint')} onClick={run}>
      {waiting ? t('polls.remind.done', { when: again }) : t('polls.remind.label')}
    </Button>
  );
}
