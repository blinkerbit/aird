// The slim "since you last looked" line under the list title: the changers'
// avatars, "6 changes since yesterday 18:40", Show only changes and Mark as
// seen. It folds away (without movement under reduced motion) when told to.
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { motionMs } from '@kit/motion';
import { t } from '@shell';
import type { Activity, Person } from '../../data/activity';
import type { People } from '../../data/who';
import { personClass, personOf, sinceText } from '../../data/who';

const MOST = 4;

/** The people in marks and removed items, newest change first. */
export function changers(activity: Activity, people: People): Person[] {
  const changes = [...activity.marks, ...activity.removed].sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  const out: Person[] = [];
  for (const change of changes) {
    const key = change.by.toLowerCase();
    if (!change.by || seen.has(key)) continue;
    seen.add(key);
    out.push(personOf(people, change.by));
  }
  return out;
}

/** Keeps its children for the fold's length after `open` goes false, so they can fold away. */
export function Folding({ open, children }: Readonly<{ open: boolean; children: ComponentChildren }>) {
  const [kept, setKept] = useState(open);
  useEffect(() => {
    if (open) {
      setKept(true);
      return;
    }
    const ms = motionMs('medium');
    if (!ms) {
      setKept(false);
      return;
    }
    const timer = setTimeout(() => setKept(false), ms);
    return () => clearTimeout(timer);
  }, [open]);
  if (!open && !kept) return null;
  return (
    <div class="lists-fold-away" data-closing={open ? undefined : ''} aria-hidden={open ? undefined : 'true'}>
      <div class="min-h-0">{children}</div>
    </div>
  );
}

export interface SinceLineProps {
  readonly activity: Activity;
  readonly people: People;
  readonly onlyChanges: boolean;
  readonly onOnlyChanges: () => void;
  readonly onMarkSeen: () => void;
}

export function SinceLine({ activity, people, onlyChanges, onOnlyChanges, onMarkSeen }: Readonly<SinceLineProps>) {
  const who = changers(activity, people);
  const shown = who.slice(0, MOST);
  const rest = who.length - shown.length;
  return (
    <div class="lists-since" role="group" aria-label={t('lists.who.sinceLabel')}>
      {who.length ? (
        <span class="lists-stack" role="img" aria-label={who.map((person) => person.name || person.username).join(', ')}>
          {shown.map((person) => (
            <Avatar key={person.username} person={{ username: person.username, name: person.name }} size={20} label="" class={`lists-avatar ${personClass(person.username)}`} />
          ))}
          {rest > 0 ? (
            <span class="kit-avatar kit-tone-neutral lists-stack-more" aria-hidden="true">
              +{rest}
            </span>
          ) : null}
        </span>
      ) : null}
      <span class="lists-since-text">{sinceText(activity)}</span>
      <span class="lists-since-tools">
        <Button size="xs" variant="ghost" icon="filter" aria-pressed={onlyChanges} class={onlyChanges ? 'btn-active' : undefined} onClick={onOnlyChanges}>
          {t('lists.who.onlyChanges')}
        </Button>
        <Button size="xs" variant="ghost" icon="check" onClick={onMarkSeen}>
          {t('lists.who.markSeen')}
        </Button>
      </span>
    </div>
  );
}
