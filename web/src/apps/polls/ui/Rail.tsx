// The polls you can open, newest activity first, with a search box and
// filters: everything, polls waiting for your vote, yours, closed ones. A dot
// marks polls waiting for your vote; an accent dot, those someone mentioned
// you in.
import { useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton, Spinner } from '@kit/states';
import { t } from '@shell';
import { whenLabel } from '../data/format';
import { pollMentions, usePollMentions } from '../data/mentions';
import type { PollRecord } from '../data/model';
import { isClosed, needsVote, pollMatches, tally } from '../data/model';
import type { PollsState } from '../data/store';

type Filter = 'all' | 'vote' | 'mine' | 'closed';
const FILTERS: readonly Filter[] = ['all', 'vote', 'mine', 'closed'];

function filterOf(filter: Filter, poll: PollRecord, now: number): boolean {
  if (filter === 'vote') return needsVote(poll, now);
  if (filter === 'mine') return poll.mine;
  if (filter === 'closed') return isClosed(poll, now);
  return true;
}

function pollIcon(poll: PollRecord): IconName {
  if (poll.visibility === 'public') return 'globe';
  return poll.people.length || poll.chats.length || !poll.mine ? 'users' : 'lock';
}

function subtitle(poll: PollRecord, now: number): string {
  const parts = [t('polls.voted', { count: tally(poll).voters })];
  if (isClosed(poll, now)) parts.push(t('polls.closed'));
  else if (poll.closesAt) parts.push(t('polls.closes', { when: whenLabel(poll.closesAt, now) }));
  if (!poll.mine) parts.push(poll.organizer);
  return parts.join(' · ');
}

function PollRow({ poll, selected, now }: Readonly<{ poll: PollRecord; selected: boolean; now: number }>) {
  const waiting = needsVote(poll, now);
  const mentioned = pollMentions.value.has(poll.id);
  return (
    <li>
      <a class="polls-rail-row" href={`/polls?id=${encodeURIComponent(poll.id)}`} aria-current={selected ? 'page' : undefined} data-closed={isClosed(poll, now) ? '' : undefined}>
        <span class="polls-rail-icon" aria-hidden="true">
          <Icon name={pollIcon(poll)} size={16} />
        </span>
        <span class="min-w-0 flex-1">
          <span class="polls-rail-title">{poll.question || t('polls.untitled')}</span>
          <span class="polls-rail-sub">{subtitle(poll, now)}</span>
        </span>
        {mentioned ? <span class="polls-mention-dot" role="img" aria-label={t('polls.mention.poll')} title={t('polls.mention.poll')} /> : null}
        {waiting ? <span class="polls-dot" role="img" aria-label={t('polls.rail.notVoted')} title={t('polls.rail.notVoted')} /> : null}
      </a>
    </li>
  );
}

export interface RailProps {
  readonly polls: PollsState;
  readonly selected: string | null;
  readonly onNew: () => void;
}

export function Rail({ polls, selected, onNew }: Readonly<RailProps>) {
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const now = Date.now();
  // Polls someone mentioned you in get a dot (kept current while the rail shows).
  usePollMentions();

  if (polls.status !== 'ready' && !polls.polls.length) {
    return (
      <nav class="polls-rail" aria-label={t('polls.rail.label')} aria-busy={polls.status === 'loading' ? 'true' : undefined}>
        {polls.status === 'error' ? <ErrorState title={t('polls.error.load')} onRetry={polls.refresh} /> : <Skeleton lines={8} />}
      </nav>
    );
  }

  const waiting = polls.polls.filter((poll) => needsVote(poll, now)).length;
  const shown = polls.polls.filter((poll) => filterOf(filter, poll, now) && pollMatches(poll, text));
  return (
    <nav class="polls-rail" aria-label={t('polls.rail.label')}>
      <div class="polls-rail-top">
        <SearchField label={t('polls.rail.search')} hideLabel placeholder={t('polls.rail.search')} value={text} onValue={setText} size="sm" />
        <div class="polls-rail-filters" role="group" aria-label={t('polls.rail.filters')}>
          {FILTERS.map((value) => (
            <Chip
              key={value}
              label={value === 'vote' && waiting ? t('polls.rail.filter.voteCount', { count: waiting }) : t(`polls.rail.filter.${value}`)}
              size="sm"
              selected={filter === value}
              onClick={() => setFilter(value)}
            />
          ))}
        </div>
      </div>
      {polls.pending.length ? (
        <ul class="polls-rail-rows">
          {polls.pending.map((question, at) => (
            <li key={`pending-${at}`} class="polls-rail-row" aria-busy="true">
              <Spinner size="xs" />
              <span class="polls-rail-title">{question}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {shown.length ? (
        <ul class="polls-rail-rows">
          {shown.map((poll) => (
            <PollRow key={poll.id} poll={poll} selected={poll.id === selected} now={now} />
          ))}
        </ul>
      ) : null}
      {!polls.polls.length && !polls.pending.length ? (
        <EmptyState
          icon="vote"
          title={t('polls.empty.title')}
          body={t('polls.empty.body')}
          action={
            <Button variant="primary" icon="plus" onClick={onNew}>
              {t('polls.new.title')}
            </Button>
          }
        />
      ) : null}
      {polls.polls.length && !shown.length ? <p class="polls-quiet">{t('polls.rail.noMatch')}</p> : null}
      <div class="polls-rail-foot">
        <IconButton icon="refresh" label={t('polls.refresh')} size="sm" variant="ghost" onClick={polls.refresh} />
      </div>
    </nav>
  );
}
