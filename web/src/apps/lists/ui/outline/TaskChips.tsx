// Planner: what a task line shows beside its text. Its status (when doing or
// blocked), priority, repeat and start; "2 of 5" for the sub-tasks done under
// it and "2 of 3" for the people who finished their part; what it waits on
// (pointing at it lights those lines up; a press goes to the first); its
// comments; and who has it, or an empty circle to take it ("Nobody has this").
import { signal } from '@preact/signals';
import { AvatarStack } from '@kit/avatar';
import { Icon } from '@kit/icons';
import { describeRule } from '@lib/planner/repeat';
import { formatLocale } from '@lib/time';
import { t } from '@shell';
import { fullWhen, whenLabel } from '../../data/format';
import type { ItemRecord } from '../../data/model';
import { blockersOf, finishedOf, isAssigned, mayTake, subtasksOf, takeTask } from '../../data/tasks';
import type { EditorContext } from './edits';

/** The lines a pointed-at task waits on (their rows light up). */
export const waitedOn = signal<ReadonlySet<string>>(new Set());

const PRIORITY_TONE: Readonly<Record<string, string | undefined>> = { urgent: 'error', high: 'warning', low: undefined, normal: undefined };

function Waits({ ctx, item }: Readonly<{ ctx: EditorContext; item: ItemRecord }>) {
  const blockers = blockersOf(ctx.items, item);
  if (!blockers.length) return null;
  const light = () => (waitedOn.value = new Set(blockers.map((entry) => entry.id)));
  const dark = () => (waitedOn.value = new Set());
  const names = blockers.map((entry) => entry.text || t('lists.item.empty')).join(', ');
  return (
    <button
      type="button"
      class="lists-chip"
      data-tone="warning"
      title={t('lists.task.waitsOnTitle', { names })}
      aria-label={t('lists.task.waitsOnTitle', { names })}
      onPointerEnter={light}
      onPointerLeave={dark}
      onFocus={light}
      onBlur={dark}
      onClick={() => {
        dark();
        const first = blockers[0];
        if (first) ctx.focusOn(first.id, 'end');
      }}
    >
      <Icon name="link" size={12} />
      {t('lists.task.waitsOn', { count: blockers.length })}
    </button>
  );
}

function Who({ ctx, item }: Readonly<{ ctx: EditorContext; item: ItemRecord }>) {
  const open = () => ctx.onDetails(item.id);
  if (item.assignees.length) {
    const people = item.assignees.map((person) => ({ username: person.user, name: ctx.nameOf?.(person.user) ?? person.user }));
    const names = people.map((person) => person.name).join(', ');
    return (
      <button type="button" class="lists-chip lists-who-chip" title={t('lists.task.assignedTo', { names })} aria-label={t('lists.task.assignedTo', { names })} onClick={open}>
        <AvatarStack people={people} size={18} max={3} />
      </button>
    );
  }
  if (!mayTake(ctx.list, item, ctx.me) || item.done) return null;
  return (
    <button type="button" class="lists-take" title={t('lists.task.nobody')} aria-label={t('lists.task.takeIt', { text: item.text || t('lists.item.empty') })} onClick={() => takeTask(ctx.list, item, ctx.me)}>
      <span class="lists-take-circle" aria-hidden="true">
        <Icon name="user-plus" size={11} />
      </span>
      <span class="lists-take-label">{t('lists.task.take')}</span>
    </button>
  );
}

type ChipProps = Readonly<{ ctx: EditorContext; item: ItemRecord; open: () => void }>;

/** Status (doing or blocked), priority, a start still to come, and repeat. */
function StateChips({ item, open }: ChipProps) {
  const later = item.startAt !== null && Date.parse(item.startAt) > Date.now();
  const flagged = item.priority === 'urgent' || item.priority === 'high' || item.priority === 'low';
  const repeat = item.repeat ? describeRule(item.repeat, formatLocale()) : '';
  return (
    <>
      {item.status === 'doing' || item.status === 'blocked' ? (
        <button type="button" class="lists-chip" data-tone={item.status === 'blocked' ? 'error' : 'info'} onClick={open}>
          {t(`lists.task.status.${item.status}`)}
        </button>
      ) : null}
      {flagged ? (
        <button type="button" class="lists-chip" data-tone={PRIORITY_TONE[item.priority]} title={t(`planner.priority.${item.priority}`)} aria-label={t(`planner.priority.${item.priority}`)} onClick={open}>
          <Icon name="flag" size={12} />
          {item.priority === 'urgent' ? t('planner.priority.urgent') : null}
        </button>
      ) : null}
      {later && item.startAt ? (
        <button type="button" class="lists-chip" title={fullWhen(item.startAt)} onClick={open}>
          {t('lists.task.starts', { when: whenLabel(item.startAt) })}
        </button>
      ) : null}
      {repeat ? (
        <button type="button" class="lists-chip" title={repeat} aria-label={repeat} onClick={open}>
          <Icon name="refresh" size={12} />
        </button>
      ) : null}
    </>
  );
}

/** "2 of 5" sub-tasks done, "2 of 3" people finished, and comments. */
function CountChips({ ctx, item, open }: ChipProps) {
  const subtasks = subtasksOf(ctx.items, item);
  const finished = finishedOf(item);
  const mineDone = isAssigned(item, ctx.me) && Boolean(item.assignees.find((person) => person.user.toLowerCase() === ctx.me.toLowerCase())?.doneAt);
  return (
    <>
      {subtasks ? (
        <span class="lists-chip" data-tone={subtasks.done === subtasks.total ? 'success' : undefined} title={t('lists.task.subtasksTitle', subtasks)}>
          <Icon name="list-checks" size={12} />
          {t('lists.task.ofCount', subtasks)}
        </span>
      ) : null}
      {finished ? (
        <button type="button" class="lists-chip" title={t('lists.task.finishedTitle', finished)} aria-label={t('lists.task.finishedTitle', finished)} onClick={open}>
          <Icon name="users" size={12} />
          {t('lists.task.ofCount', finished)}
          {mineDone ? <Icon name="check" size={12} /> : null}
        </button>
      ) : null}
      {item.commentCount ? (
        <button type="button" class="lists-chip" title={t('lists.comments.count', { count: item.commentCount })} aria-label={t('lists.comments.count', { count: item.commentCount })} onClick={open}>
          <Icon name="message" size={12} />
          {item.commentCount}
        </button>
      ) : null}
    </>
  );
}

export function TaskChips({ ctx, item }: Readonly<{ ctx: EditorContext; item: ItemRecord }>) {
  if (item.kind !== 'checkbox') return null;
  const open = () => ctx.onDetails(item.id);
  return (
    <>
      <StateChips ctx={ctx} item={item} open={open} />
      <Waits ctx={ctx} item={item} />
      <CountChips ctx={ctx} item={item} open={open} />
      <Who ctx={ctx} item={item} />
    </>
  );
}
