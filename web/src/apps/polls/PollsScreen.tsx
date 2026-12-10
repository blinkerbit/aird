// Polls (/polls): the polls you can open on one side, the open one
// (/polls?id=…) on the other. On phones the poll takes the screen and Back
// returns to the list.
import { useEffect, useId, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { Panes } from '@kit/layout';
import { EmptyState } from '@kit/states';
import { navigate, t, useMe } from '@shell';
import { followOldFrames } from './data/live';
import type { PollRecord } from './data/model';
import { usePolls } from './data/store';
import { PollDialog } from './ui/PollDialog';
import { PollView } from './ui/PollView';
import { Rail } from './ui/Rail';

export default function PollsScreen({ query }: Readonly<RouteProps>) {
  const headingId = useId();
  const me = useMe()?.user.username ?? '';
  const id = query['id'] || null;
  const polls = usePolls();
  // undefined: closed; null: a new poll.
  const [editing, setEditing] = useState<PollRecord | null | undefined>(undefined);

  useEffect(() => followOldFrames(), []);

  // The command bar's "New poll" (?new=1): open the dialog, keep the open poll.
  useEffect(() => {
    if (query['new'] !== '1') return;
    setEditing(null);
    navigate(id ? `/polls?id=${encodeURIComponent(id)}` : '/polls', { replace: true });
  }, [query['new']]);

  return (
    <section class="polls-screen" aria-labelledby={headingId}>
      <header class="polls-header">
        <h1 id={headingId} class="polls-title">
          {t('polls.title')}
        </h1>
        <Button variant="primary" icon="plus" onClick={() => setEditing(null)} title={t('polls.new.shortcut')}>
          {t('polls.new.title')}
        </Button>
      </header>
      <Panes
        class="polls-panes"
        list={<Rail polls={polls} selected={id} onNew={() => setEditing(null)} />}
        detail={id ? <PollView key={id} id={id} onEdit={setEditing} /> : null}
        empty={
          <EmptyState
            icon="vote"
            title={t('polls.pick.title')}
            body={t('polls.pick.body')}
            action={
              <Button variant="secondary" icon="plus" onClick={() => setEditing(null)}>
                {t('polls.new.title')}
              </Button>
            }
          />
        }
      />
      <PollDialog open={editing !== undefined} poll={editing ?? null} me={me} onClose={() => setEditing(undefined)} />
    </section>
  );
}
