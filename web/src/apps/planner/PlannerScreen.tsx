// The Planner (/planner): My tasks, Lists and Polls in one space. The rail
// has My tasks and Decisions, then Lists or Polls; the pane shows what is
// picked: a list (?list=<id>, a line in it with &note=<id>), a poll
// (?poll=<id>), Decisions (?view=decisions) or My tasks (?view=tasks, and on
// tablets and desktops whenever nothing else is open). Old /lists and /polls
// addresses come here (manifest.ts legacyUrls); ?note=<line> alone finds its
// list; ?newList=1 and ?newPoll=1 open the new-list and new-poll forms.
import { useEffect, useId, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { getEngine } from '@engine';
import { Panes } from '@kit/layout';
import { toast } from '@kit/toast';
import { navigate, t, useMe, useSetting, useTile } from '@shell';
import type { GroupRecord } from './lists-bridge';
import { GroupDialog, ListDialog, ListView, registerListsIcons, useIndex } from './lists-bridge';
import { PollDialog, PollView } from './polls-bridge';
import type { PollRecord } from './polls-bridge';
import { Decisions } from './ui/Decisions';
import { MyTasks } from './ui/MyTasks';
import type { Here, RailTab } from './ui/PlannerRail';
import { PlannerRail } from './ui/PlannerRail';

export const RAIL_SETTING = 'planner.rail';

/** What the address asks for. */
export function placeOf(query: Readonly<Record<string, string>>): { readonly here: Here; readonly list: string | null; readonly note: string | null; readonly poll: string | null; readonly view: string | null } {
  const list = query['list'] || null;
  const note = query['note'] || null;
  const poll = query['poll'] || null;
  const view = query['view'] || null;
  let here: Here = null;
  if (list) here = 'list';
  else if (poll) here = 'poll';
  else if (view === 'decisions' || view === 'tasks') here = view;
  return { here, list, note, poll, view };
}

/** The rail shows what is open (a poll: Polls), else what the address says (?view=polls), else the last choice. */
export function railTab(place: ReturnType<typeof placeOf>, saved: RailTab | undefined): RailTab {
  if (place.poll || place.view === 'polls') return 'polls';
  if (place.list || place.view === 'lists') return 'lists';
  return saved ?? 'lists';
}

/** ?note=<line> without its list: ask the server which list has it, then open it there. */
function useFindNote(list: string | null, note: string | null, tile: string | null): void {
  useEffect(() => {
    if (list || !note) return;
    let live = true;
    getEngine()
      .http.get<{ listId?: string }>('/api/next/lists/find', { query: { item: note } })
      .then(
        (found) => {
          if (live && found.listId) navigate(`/planner?list=${encodeURIComponent(found.listId)}&note=${encodeURIComponent(note)}`, { replace: true, tile });
        },
        () => {
          if (!live) return;
          toast({ message: t('planner.error.noteGone'), tone: 'error' });
          navigate('/planner', { replace: true, tile });
        },
      );
    return () => {
      live = false;
    };
  }, [list, note]);
}

export default function PlannerScreen({ query }: Readonly<RouteProps>) {
  registerListsIcons();
  const headingId = useId();
  const me = useMe()?.user.username ?? '';
  const tile = useTile();
  const place = placeOf(query);
  const index = useIndex();
  const [savedTab, setSavedTab] = useSetting<RailTab | undefined>(RAIL_SETTING);
  const tab = railTab(place, savedTab);
  const [creating, setCreating] = useState<{ readonly groupId: string | null } | null>(null);
  const [group, setGroup] = useState<GroupRecord | null | undefined>(undefined);
  // undefined: closed; null: a new poll.
  const [editingPoll, setEditingPoll] = useState<PollRecord | null | undefined>(undefined);
  useFindNote(place.list, place.note, tile);

  // The command bar's New list / New poll (old ?new=1 links come here as ?newList=1 / ?newPoll=1).
  useEffect(() => {
    if (query['newList'] === '1') setCreating({ groupId: null });
    if (query['newPoll'] === '1') setEditingPoll(null);
    if (query['newList'] !== '1' && query['newPoll'] !== '1') return;
    const keep = new URLSearchParams();
    for (const key of ['list', 'note', 'poll', 'view']) if (query[key]) keep.set(key, query[key] ?? '');
    navigate(keep.size ? `/planner?${keep.toString()}` : '/planner', { replace: true, tile });
  }, [query['newList'], query['newPoll']]);

  const pickTab = (next: RailTab) => {
    setSavedTab(next);
    if (place.view === 'lists' || place.view === 'polls') navigate(`/planner?view=${next}`, { replace: true, tile });
  };

  let detail = null;
  if (place.list) detail = <ListView key={place.list} id={place.list} note={place.note} groups={index.groups} me={me} />;
  else if (place.poll) detail = <PollView key={place.poll} id={place.poll} onEdit={setEditingPoll} />;
  else if (place.here === 'decisions') detail = <Decisions />;
  else if (place.here === 'tasks') detail = <MyTasks me={me} />;

  return (
    <section class="planner-screen" aria-labelledby={headingId}>
      <h1 id={headingId} class="sr-only">
        {t('planner.title')}
      </h1>
      <Panes
        class="planner-panes"
        list={<PlannerRail tab={tab} onTab={pickTab} here={place.here ?? 'tasks'} list={place.list} poll={place.poll} onNewList={(groupId) => setCreating({ groupId })} onEditGroup={setGroup} onNewPoll={() => setEditingPoll(null)} />}
        detail={detail}
        empty={<MyTasks me={me} />}
      />
      <ListDialog open={creating !== null} list={null} groups={index.groups} groupId={creating?.groupId ?? null} me={me} onClose={() => setCreating(null)} />
      <GroupDialog open={group !== undefined} group={group ?? null} me={me} onClose={() => setGroup(undefined)} />
      <PollDialog open={editingPoll !== undefined} poll={editingPoll ?? null} me={me} onClose={() => setEditingPoll(undefined)} />
    </section>
  );
}
