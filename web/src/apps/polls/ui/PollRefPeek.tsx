// A '%%poll' reference's peek and large view. The peek: whether it's open
// (and until when), the results with their bars (they grow in), and voting
// right there while it's open; votes are anonymous, as in Polls. The large
// view is the poll as Polls shows it. Both come from the engine, so a vote
// shows at once and others' votes follow. An end-to-end poll shows opened,
// and its organizer opening it here seals it if its words are still plain.
import { useState } from 'preact/hooks';
import type { RefPeekProps, RefViewProps } from '@contracts/refs';
import { useRecord } from '@engine';
import type { DataRecord } from '@engine';
import { Skeleton } from '@kit/states';
import { navigate, t, useMe } from '@shell';
import { isClosed, ms, toPoll } from '../data/model';
import { pollsWhere } from '../data/store';
import { e2eeFlag } from '../e2ee/sealed';
import { useSealIfDue } from '../e2ee/ui';
import { openPoll } from '../e2ee/view';
import { PollDialog } from './PollDialog';
import { Ballot, Facts, PollView, useNow } from './PollView';

function usePeekPoll(id: string) {
  const { record, status } = useRecord<DataRecord>(id ? pollsWhere : null, id || null);
  return { poll: record ? toPoll(openPoll(record)) : record, status };
}

export function PollRefPeek({ item }: Readonly<RefPeekProps>) {
  const id = item.entity?.id ?? '';
  const { poll } = usePeekPoll(id);
  const now = useNow(ms(poll?.closesAt));
  useSealIfDue(poll, e2eeFlag());
  if (poll === null) return <p class="text-sm text-fg-muted">{t('polls.gone.body')}</p>;
  if (poll === undefined) return <Skeleton lines={4} />;
  const closed = isClosed(poll, now);
  return (
    <div class="polls-ref-peek">
      <Facts poll={poll} closed={closed} now={now} />
      <Ballot key={poll.id} poll={poll} closed={closed} />
    </div>
  );
}

/** The large view: the poll as in Polls (Edit opens the same dialog). */
export function PollRefView({ item, onClose }: Readonly<RefViewProps>) {
  const id = item.entity?.id ?? '';
  const { poll } = usePeekPoll(id);
  const [editing, setEditing] = useState(false);
  const me = useMe()?.user.username ?? '';
  if (!id) return <p class="text-sm text-fg-muted">{t('polls.gone.body')}</p>;
  return (
    <div class="polls-ref-view">
      <PollView
        id={id}
        onEdit={() => {
          if (poll) setEditing(true);
          else {
            onClose();
            navigate(`/polls?id=${encodeURIComponent(id)}`);
          }
        }}
      />
      <PollDialog open={editing && Boolean(poll)} poll={poll ?? null} me={me} onClose={() => setEditing(false)} />
    </div>
  );
}
