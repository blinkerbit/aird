// Items someone removed since you last looked: one folded row per person,
// where the first of them was ("2 removed by Ravi"). Opened, it lists them
// struck through, each with Restore for people who may edit the list.
import { useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import type { Removed } from '../../data/activity';
import type { Ghost, People } from '../../data/who';
import { firstName, personClass, personOf } from '../../data/who';

export interface GhostRowProps {
  readonly ghost: Ghost;
  readonly people: People;
  readonly canRestore: boolean;
  readonly onRestore: (removed: Removed) => void;
}

export function GhostRow({ ghost, people, canRestore, onRestore }: Readonly<GhostRowProps>) {
  const [open, setOpen] = useState(false);
  const person = personOf(people, ghost.by);
  const depth = ghost.items[0]?.item.depth ?? 0;
  return (
    <li class={`lists-ghost ${personClass(ghost.by)}`} data-ghost={`ghost:${ghost.key}`} style={{ '--depth': String(depth) }}>
      <button type="button" class="lists-ghost-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
        <Avatar person={{ username: person.username, name: person.name }} size={16} label="" class="lists-avatar" />
        <span>{t('lists.who.removedBy', { count: ghost.items.length, name: firstName(person) })}</span>
      </button>
      {open ? (
        <ul class="lists-ghost-items" aria-label={t('lists.who.removedList', { name: person.name || person.username })}>
          {ghost.items.map((removed) => (
            <li key={removed.itemId} class="lists-ghost-item">
              <s class="lists-ghost-text">{removed.text || removed.item.text || t('lists.item.empty')}</s>
              {canRestore ? (
                <Button size="xs" variant="ghost" icon="undo" onClick={() => onRestore(removed)} aria-label={t('lists.who.restoreItem', { text: removed.text || t('lists.item.empty') })}>
                  {t('lists.who.restore')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
