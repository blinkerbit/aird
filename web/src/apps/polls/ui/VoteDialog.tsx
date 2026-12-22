// Vote on a poll without leaving where you are (the Planner: a chat card's
// "Vote" runs the hidden polls.vote action, which opens this): the question,
// the ballot and, once decided, the result; "Open poll" goes to the full page.
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { RefText } from '@kit/ref';
import { EmptyState, Skeleton } from '@kit/states';
import { navigate, t } from '@shell';
import { isClosed, ms } from '../data/model';
import { useWatchedPoll } from '../data/store';
import { Outcome } from './Outcome';
import { Ballot, Facts, useNow, usePlanner } from './PollView';

function VoteBody({ id, onDone }: Readonly<{ id: string; onDone: () => void }>) {
  const poll = useWatchedPoll(id);
  const now = useNow(ms(poll?.closesAt));
  const planner = usePlanner();
  if (poll === null) return <EmptyState icon="vote" title={t('polls.gone.title')} body={t('polls.gone.body')} />;
  if (poll === undefined) return <Skeleton lines={5} />;
  const closed = isClosed(poll, now);
  return (
    <div class="polls-vote-body">
      <p class="polls-question polls-vote-question">
        <RefText text={poll.question} />
      </p>
      <Facts poll={poll} closed={closed} now={now} />
      {planner ? <Outcome poll={poll} /> : null}
      <Ballot key={poll.id} poll={poll} closed={closed} />
      <div class="polls-form-actions">
        <Button
          variant="ghost"
          icon="external-link"
          onClick={() => {
            onDone();
            navigate(`/polls?id=${encodeURIComponent(id)}`);
          }}
        >
          {t('polls.vote.open')}
        </Button>
        <Button variant="secondary" onClick={onDone}>
          {t('polls.vote.done')}
        </Button>
      </div>
    </div>
  );
}

/** Opens the vote dialog for `pollId`; resolves when it closes. */
export async function openVote(pollId: string): Promise<void> {
  await openDialog<true>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('polls.vote.title')} size="md" variant="sheet">
      <VoteBody id={pollId} onDone={() => slot.done(true)} />
    </Dialog>
  ));
}
