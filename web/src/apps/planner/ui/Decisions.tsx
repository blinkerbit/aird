// Decisions: polls that have closed, newest first, each with what was decided
// (the winner, or that there was none) and when. A press opens the poll.
import { useMemo } from 'preact/hooks';
import { EmptyState } from '@kit/states';
import { Icon } from '@kit/icons';
import { formatLocale } from '@lib/time';
import { navigate, t } from '@shell';
import { BackToRail } from './Back';
import type { PollRecord } from '../polls-bridge';
import { isClosed, optionText, usePolls, winnerOf } from '../polls-bridge';

/** When a closed poll was decided (or closed), for ordering and saying so. */
export function decidedAt(poll: PollRecord): string {
  return poll.result?.decidedAt ?? poll.closesAt ?? poll.updatedAt;
}

export function decisionsOf(polls: readonly PollRecord[], now = Date.now()): PollRecord[] {
  return polls.filter((poll) => poll.decided || isClosed(poll, now)).sort((a, b) => decidedAt(b).localeCompare(decidedAt(a)));
}

function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleDateString(formatLocale(), { day: 'numeric', month: 'short', year: 'numeric' }) : '';
}

export function Decisions() {
  const polls = usePolls();
  const closed = useMemo(() => decisionsOf(polls.polls), [polls.polls]);
  const locale = formatLocale();
  return (
    <section class="planner-decisions" aria-labelledby="planner-decisions-title">
      <header class="planner-mytasks-head">
        <BackToRail />
        <h2 id="planner-decisions-title" class="planner-pane-title">
          {t('planner.decisions.title')}
        </h2>
      </header>
      {!closed.length ? (
        <EmptyState icon="vote" title={t('planner.decisions.empty.title')} body={t('planner.decisions.empty.body')} />
      ) : (
        <ul class="planner-decision-list">
          {closed.map((poll) => {
            const winner = winnerOf(poll);
            const votes = poll.othersVoted + (poll.myVotes.length ? 1 : 0);
            return (
              <li key={poll.id}>
                <button type="button" class="planner-decision" onClick={() => navigate(`/planner?poll=${encodeURIComponent(poll.id)}`)}>
                  <Icon name={winner ? 'trophy' : 'vote'} size={18} />
                  <span class="planner-decision-body">
                    <span class="planner-decision-question">{poll.question}</span>
                    <span class="planner-decision-answer" data-none={winner ? undefined : ''}>
                      {winner ? t('planner.decisions.winner', { answer: optionText(winner, locale) }) : t('planner.decisions.noWinner')}
                    </span>
                    <span class="planner-decision-meta">
                      {t('planner.decisions.closed', { when: when(decidedAt(poll)) })} · {t('planner.decisions.votes', { count: votes })}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
