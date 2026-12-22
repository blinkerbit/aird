// Planner: a list's tasks as a board, one column per status (To do, Doing,
// Blocked, Done). A card moves by dragging it to another column, or from the
// keyboard: ← and → move it a column, Enter opens its details. A press on a
// card opens its details too (on phones, where its status is changed).
import { useState } from 'preact/hooks';
import { AvatarStack } from '@kit/avatar';
import { Icon } from '@kit/icons';
import type { TaskStatus } from '@lib/planner/types';
import { t } from '@shell';
import { fullWhen, isOverdue, whenLabel } from '../../data/format';
import type { ItemRecord, ListRecord } from '../../data/model';
import { STATUSES } from '../../data/model';
import { blockersOf, mayTick, setStatus, subtasksOf } from '../../data/tasks';

export interface ViewProps {
  readonly list: ListRecord;
  readonly items: readonly ItemRecord[];
  readonly me: string;
  readonly onDetails: (id: string) => void;
  /** A person's name, for avatars. */
  readonly nameOf: (username: string) => string;
}

const DRAG_TYPE = 'application/x-aird-task';

/** The tasks of a list (its checkbox lines). */
export function tasksOf(items: readonly ItemRecord[]): ItemRecord[] {
  return items.filter((item) => item.kind === 'checkbox');
}

function Card({ list, item, items, me, nameOf, onDetails, onMove, dragging, onDrag }: Readonly<ViewProps & { item: ItemRecord; onMove: (item: ItemRecord, step: -1 | 1) => void; dragging: boolean; onDrag: (id: string | null) => void }>) {
  const movable = mayTick(list, item, me);
  const subtasks = subtasksOf(items, item);
  const waits = blockersOf(items, item).length;
  const people = item.assignees.map((person) => ({ username: person.user, name: nameOf(person.user) }));
  return (
    <li
      class="lists-card"
      data-dragging={dragging ? '' : undefined}
      data-priority={item.priority}
      tabIndex={0}
      draggable={movable}
      aria-label={t('lists.board.card', { text: item.text || t('lists.item.empty'), status: t(`lists.task.status.${item.status}`) })}
      aria-describedby={movable ? 'lists-board-keys' : undefined}
      onClick={() => onDetails(item.id)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onDetails(item.id);
        } else if (movable && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault();
          onMove(item, event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
      onDragStart={(event) => {
        event.dataTransfer?.setData(DRAG_TYPE, item.id);
        event.dataTransfer?.setData('text/plain', item.text);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        onDrag(item.id);
      }}
      onDragEnd={() => onDrag(null)}
    >
      <span class="lists-card-text">{item.text || t('lists.item.empty')}</span>
      <span class="lists-card-meta">
        {item.priority === 'urgent' || item.priority === 'high' ? <Icon name="flag" size={12} label={t(`planner.priority.${item.priority}`)} /> : null}
        {item.dueAt ? (
          <span class="lists-chip" data-tone={isOverdue(item.dueAt, item.done) ? 'error' : undefined} title={fullWhen(item.dueAt)}>
            <Icon name="calendar" size={12} />
            {whenLabel(item.dueAt)}
          </span>
        ) : null}
        {subtasks ? <span class="lists-chip">{t('lists.task.ofCount', subtasks)}</span> : null}
        {waits ? (
          <span class="lists-chip" data-tone="warning">
            <Icon name="link" size={12} />
            {t('lists.task.waitsOn', { count: waits })}
          </span>
        ) : null}
        {item.commentCount ? (
          <span class="lists-chip">
            <Icon name="message" size={12} />
            {item.commentCount}
          </span>
        ) : null}
        {people.length ? <AvatarStack people={people} size={18} max={3} /> : null}
      </span>
    </li>
  );
}

export function Board(props: Readonly<ViewProps>) {
  const { list, items } = props;
  const tasks = tasksOf(items);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const move = (item: ItemRecord, step: -1 | 1) => {
    const next = STATUSES[STATUSES.indexOf(item.status) + step];
    if (next) setStatus(list, item, next);
  };
  const drop = (status: TaskStatus, id: string) => {
    const item = tasks.find((entry) => entry.id === id);
    if (item && mayTick(list, item, props.me)) setStatus(list, item, status);
  };
  if (!tasks.length) return <p class="lists-quiet">{t('lists.board.empty')}</p>;
  return (
    <div class="lists-board" role="region" aria-label={t('lists.view.board')}>
      <p id="lists-board-keys" class="sr-only">
        {t('lists.board.keys')}
      </p>
      {STATUSES.map((status) => {
        const column = tasks.filter((item) => item.status === status);
        return (
          <section
            key={status}
            class="lists-board-column"
            data-status={status}
            data-over={over === status ? '' : undefined}
            aria-label={t('lists.board.column', { status: t(`lists.task.status.${status}`), count: column.length })}
            onDragOver={(event) => {
              if (!dragged) return;
              event.preventDefault();
              if (over !== status) setOver(status);
            }}
            onDragLeave={() => setOver((current) => (current === status ? null : current))}
            onDrop={(event) => {
              event.preventDefault();
              const id = event.dataTransfer?.getData(DRAG_TYPE) || dragged;
              setOver(null);
              setDragged(null);
              if (id) drop(status, id);
            }}
          >
            <h3 class="lists-board-head">
              <span>{t(`lists.task.status.${status}`)}</span>
              <span class="lists-board-count">{column.length}</span>
            </h3>
            <ul class="lists-board-cards">
              {column.map((item) => (
                <Card key={item.id} {...props} item={item} onMove={move} dragging={dragged === item.id} onDrag={setDragged} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
