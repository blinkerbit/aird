// The Activity side panel: the open list's history as a timeline by person
// and time ("Asha · 10:40 — checked Milk, Eggs; added Bread"). Moves,
// restores and renames show here too. Tapping an entry scrolls to its row and
// washes it in the person's colour. It is drawn inside the open list (a column
// on desktops, a sheet over the list elsewhere and in a narrow list), not as a
// sidebar of the whole app, so it follows the same window convention as every
// other section.
import { useRef } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { Avatar } from '@kit/avatar';
import { useBreakpoint } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import type { Activity } from '../../data/activity';
import type { ActivityGroup, People } from '../../data/who';
import { firstName, groupEntries, groupText, personClass, personOf, whenShort } from '../../data/who';

export interface PanelData {
  readonly activity: Activity | null;
  readonly failed: boolean;
  readonly people: People;
  readonly onJump: (group: ActivityGroup) => void;
  readonly onRetry: () => void;
}

function Body({ data, onJump }: Readonly<{ data: PanelData; onJump: (group: ActivityGroup) => void }>) {
  if (!data.activity) {
    return data.failed ? <ErrorState title={t('lists.who.failed')} onRetry={data.onRetry} /> : <Skeleton lines={5} />;
  }
  const groups = groupEntries(data.activity.entries);
  if (!groups.length) return <EmptyState icon="history" title={t('lists.who.none')} body={t('lists.who.noneBody')} />;
  return (
    <ol class="lists-activity" aria-label={t('lists.who.activity')}>
      {groups.map((group) => (
        <ActivityRow key={group.key} group={group} people={data.people} onJump={onJump} />
      ))}
    </ol>
  );
}

/** The open list's activity, inside the list view. `onClose` hides it; the button that opened it owns the state. */
export function ActivityPanel({ data, onClose }: Readonly<{ data: PanelData; onClose: () => void }>) {
  // On phones the panel is a sheet over the list: a jump steps aside to show the row.
  // So does it in a narrow list on a wider screen, where lists.css lays it over the list too.
  const phone = useBreakpoint() === 'phone';
  const panel = useRef<HTMLElement>(null);
  const covers = () => phone || (panel.current !== null && getComputedStyle(panel.current).position === 'absolute');
  return (
    <aside ref={panel} class={phone ? 'lists-activity-panel lists-activity-sheet' : 'lists-activity-panel'} aria-label={t('lists.who.activity')}>
      <header class="lists-activity-head">
        <span class="lists-activity-title">{t('lists.who.activity')}</span>
        <IconButton icon="x" size="sm" variant="ghost" label={t('core.action.close')} onClick={onClose} />
      </header>
      <div class="lists-activity-body">
        <Body
          data={data}
          onJump={(group) => {
            data.onJump(group);
            if (covers()) onClose();
          }}
        />
      </div>
    </aside>
  );
}

function ActivityRow({ group, people, onJump }: Readonly<{ group: ActivityGroup; people: People; onJump: (group: ActivityGroup) => void }>) {
  const person = personOf(people, group.by);
  const body = (
    <>
      <Avatar person={{ username: person.username, name: person.name }} size={24} label="" class="lists-avatar" />
      <span class="lists-activity-text">
        <span class="lists-activity-who">
          {firstName(person)} · {whenShort(group.at)}
        </span>
        <span class="lists-activity-what"> — {groupText(group)}</span>
      </span>
    </>
  );
  return (
    <li class={personClass(group.by)}>
      {group.itemIds.length ? (
        <button type="button" class="lists-activity-entry" title={t('lists.who.jump')} onClick={() => onJump(group)}>
          {body}
        </button>
      ) : (
        <div class="lists-activity-entry">{body}</div>
      )}
    </li>
  );
}
