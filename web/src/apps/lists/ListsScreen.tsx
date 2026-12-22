// Lists (/lists): the lists you can open on one side, the open one
// (/lists?id=…, a line in it with &note=…) on the other. On phones the open
// list takes the screen and Back returns to the rail.
import { useEffect, useId, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Panes } from '@kit/layout';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t, useMe, useTile } from '@shell';
import { adoptOldLists } from './data/migrate';
import type { GroupRecord } from './data/model';
import { useIndex } from './data/store';
import { plannerOn } from './data/tasks';
import { GroupDialog } from './ui/GroupDialog';
import { ListDialog } from './ui/ListDialog';
import { ListView } from './ui/ListView';
import { Rail } from './ui/Rail';

export default function ListsScreen({ query }: Readonly<RouteProps>) {
  const headingId = useId();
  const me = useMe()?.user.username ?? '';
  const id = query['id'] || null;
  const note = query['note'] || null;
  const index = useIndex();
  // Effects and answers that come later go to this screen's tile, not whichever is focused by then.
  const tile = useTile();
  const [creating, setCreating] = useState<{ readonly groupId: string | null } | null>(null);
  // undefined: closed; null: a new group.
  const [group, setGroup] = useState<GroupRecord | null | undefined>(undefined);

  // With the Planner, Lists opens inside it (a tile kept from before, an old link): the shell moves the address.
  const planner = plannerOn();
  useEffect(() => {
    if (!planner) return;
    const here = new URLSearchParams();
    for (const key of ['id', 'note', 'new']) if (query[key]) here.set(key, query[key] ?? '');
    navigate(here.size ? `/lists?${here.toString()}` : '/lists', { replace: true, tile });
  }, [planner]);

  // Edits and pins the old Lists page left in this browser.
  useEffect(() => {
    if (me) void adoptOldLists(me);
  }, [me]);

  // The command bar's "New list" (?new=1): open the dialog, keep the open list.
  useEffect(() => {
    if (query['new'] !== '1') return;
    setCreating({ groupId: null });
    const keep = new URLSearchParams();
    if (id) keep.set('id', id);
    if (note) keep.set('note', note);
    navigate(keep.size ? `/lists?${keep.toString()}` : '/lists', { replace: true, tile });
  }, [query['new']]);

  // A link that names only the line (calendar copies of list items): find its list.
  useEffect(() => {
    if (id || !note) return;
    let live = true;
    getEngine()
      .http.get<{ listId?: string }>('/api/next/lists/find', { query: { item: note } })
      .then(
        (found) => {
          if (live && found.listId) navigate(`/lists?id=${encodeURIComponent(found.listId)}&note=${encodeURIComponent(note)}`, { replace: true, tile });
        },
        () => {
          if (!live) return;
          toast({ message: t('lists.error.noteGone'), tone: 'error' });
          navigate('/lists', { replace: true, tile });
        },
      );
    return () => {
      live = false;
    };
  }, [id, note]);

  const newList = (groupId: string | null = null) => setCreating({ groupId });

  return (
    <section class="lists-screen" aria-labelledby={headingId}>
      <header class="lists-header">
        <h1 id={headingId} class="lists-title">
          {t('lists.title')}
        </h1>
        <Button variant="primary" icon="plus" onClick={() => newList(null)} title={t('lists.new.shortcut')}>
          {t('lists.new.title')}
        </Button>
      </header>
      <Panes
        class="lists-panes"
        list={<Rail index={index} selected={id} onNewList={newList} onEditGroup={setGroup} />}
        detail={id ? <ListView key={id} id={id} note={note} groups={index.groups} me={me} /> : null}
        empty={
          <EmptyState
            icon="list-checks"
            title={t('lists.pick.title')}
            body={t('lists.pick.body')}
            action={
              <Button variant="secondary" icon="plus" onClick={() => newList(null)}>
                {t('lists.new.title')}
              </Button>
            }
          />
        }
      />
      <ListDialog open={creating !== null} list={null} groups={index.groups} groupId={creating?.groupId ?? null} me={me} onClose={() => setCreating(null)} />
      <GroupDialog open={group !== undefined} group={group ?? null} me={me} onClose={() => setGroup(undefined)} />
    </section>
  );
}
