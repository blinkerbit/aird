// The peeks of '$$groceries' and '$$groceries/milk-ab12', and their large
// view. A list's peek: who it's from, "3 of 8 done" with a bar, and its first
// lines, which can be ticked right there (by the people who may change them).
// A line's peek: the line (tickable too), its list, its due time, people and
// notes. The large view is the list itself, as in Lists (the line marked).
// Everything comes from the engine, so ticks show at once and follow others'.
import type { RefPeekProps, RefViewProps } from '@contracts/refs';
import { Icon } from '@kit/icons';
import { RefText } from '@kit/ref';
import { Skeleton } from '@kit/states';
import { t, useMe } from '@shell';
import { fullWhen, isOverdue, progressLabel, whenLabel } from '../../data/format';
import { listOfUrl } from '../../data/mentions';
import type { ItemRecord, ListRecord } from '../../data/model';
import { progress } from '../../data/model';
import { changeItems, useIndex, useListRecord, useOutline } from '../../data/store';
import { ListView } from '../ListView';
import { mayEditItem } from '../outline/edits';

/** Lines a list's peek shows; the rest are "and N more". */
export const PEEK_LINES = 6;

function toggle(list: ListRecord, item: ItemRecord): void {
  changeItems(list.id, { update: { [item.id]: { done: !item.done } }, label: t(item.done ? 'lists.change.undone' : 'lists.change.done') });
}

function PeekLine({ list, item, me }: Readonly<{ list: ListRecord; item: ItemRecord; me: string }>) {
  const editable = mayEditItem(list, item, me);
  const text = item.text.split('\n')[0] || t('lists.item.empty');
  return (
    <li class="lists-ref-line" data-kind={item.kind} data-done={item.done ? '' : undefined} style={{ '--depth': String(Math.min(item.depth, 3)) }}>
      {item.kind === 'checkbox' ? (
        <input
          type="checkbox"
          class="checkbox checkbox-xs checkbox-primary lists-ref-box"
          checked={item.done}
          disabled={!editable}
          aria-label={t(item.done ? 'lists.item.markUndone' : 'lists.item.markDone', { text })}
          onChange={() => toggle(list, item)}
        />
      ) : (
        <span class="lists-ref-bullet" aria-hidden="true" />
      )}
      <span class="lists-ref-line-text">
        <RefText text={text} />
      </span>
    </li>
  );
}

function Progress({ list, items }: Readonly<{ list: ListRecord; items: readonly ItemRecord[] }>) {
  const counted = progress(items);
  const label = progressLabel(counted, items.length);
  return (
    <div class="lists-ref-progress">
      <span class="text-sm">{label}</span>
      {counted.total > 0 ? (
        <span class="lists-ref-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={counted.total} aria-valuenow={counted.done}>
          <span class="lists-ref-bar-fill" style={{ '--done': String(counted.done / counted.total) }} />
        </span>
      ) : null}
      {list.mine ? null : <span class="text-xs text-fg-muted">{t('lists.meta.from', { owner: list.organizer })}</span>}
    </div>
  );
}

function Missing() {
  return <p class="text-sm text-fg-muted">{t('lists.gone.body')}</p>;
}

export function ListPeek({ item }: Readonly<RefPeekProps>) {
  const id = item.entity?.id ?? '';
  return id ? <ListPeekBody id={id} /> : <Missing />;
}

function ListPeekBody({ id }: Readonly<{ id: string }>) {
  const list = useListRecord(id);
  const outline = useOutline(id);
  const me = useMe()?.user.username ?? '';
  if (list === null) return <Missing />;
  if (list === undefined || (outline.status === 'loading' && !outline.items.length)) return <Skeleton lines={4} />;
  const shown = outline.items.filter((line) => line.text.trim()).slice(0, PEEK_LINES);
  const more = outline.items.filter((line) => line.text.trim()).length - shown.length;
  return (
    <div class="lists-ref-peek">
      <Progress list={list} items={outline.items} />
      {shown.length ? (
        <ul class="lists-ref-lines" aria-label={t('lists.ref.lines')}>
          {shown.map((line) => (
            <PeekLine key={line.id} list={list} item={line} me={me} />
          ))}
        </ul>
      ) : (
        <p class="text-sm text-fg-muted">{t('lists.empty.short')}</p>
      )}
      {more > 0 ? <p class="lists-ref-more">{t('lists.ref.more', { count: more })}</p> : null}
    </div>
  );
}

export function LinePeek({ item }: Readonly<RefPeekProps>) {
  const lineId = item.entity?.id ?? '';
  const listId = listOfUrl(item.entity?.url ?? '');
  return lineId && listId ? <LinePeekBody listId={listId} lineId={lineId} /> : <Missing />;
}

function LinePeekBody({ listId, lineId }: Readonly<{ listId: string; lineId: string }>) {
  const list = useListRecord(listId);
  const outline = useOutline(listId);
  const me = useMe()?.user.username ?? '';
  if (list === null) return <Missing />;
  if (list === undefined || (outline.status === 'loading' && !outline.items.length)) return <Skeleton lines={3} />;
  const line = outline.items.find((entry) => entry.id === lineId);
  if (!line) return outline.status === 'ready' ? <p class="text-sm text-fg-muted">{t('lists.ref.lineGone')}</p> : <Skeleton lines={3} />;
  return (
    <div class="lists-ref-peek">
      <ul class="lists-ref-lines" aria-label={t('lists.ref.line')}>
        <PeekLine list={list} item={{ ...line, depth: 0 }} me={me} />
      </ul>
      <p class="lists-ref-in">
        <Icon name="list-checks" size={14} />
        {t('lists.ref.inList', { title: list.title || t('lists.untitled') })}
      </p>
      {line.dueAt ? (
        <p class="lists-ref-in" data-tone={isOverdue(line.dueAt, line.done) ? 'error' : undefined} title={fullWhen(line.dueAt)}>
          <Icon name="calendar" size={14} />
          {whenLabel(line.dueAt)}
        </p>
      ) : null}
      {line.members.length || line.groups.length ? (
        <p class="lists-ref-in">
          <Icon name="users" size={14} />
          {[...line.members, ...line.groups.map((group) => `@@${group.name}`)].join(', ')}
        </p>
      ) : null}
      {line.notes.trim() ? (
        <p class="lists-ref-notes">
          <RefText text={line.notes.trim().slice(0, 400)} />
        </p>
      ) : null}
    </div>
  );
}

/** The large view: the list as in Lists (a line's reference marks and scrolls to its line). */
export function ListRefView({ item }: Readonly<RefViewProps>) {
  const line = item.kind === 'line';
  const listId = line ? listOfUrl(item.entity?.url ?? '') : (item.entity?.id ?? '');
  const index = useIndex();
  const me = useMe()?.user.username ?? '';
  if (!listId) return <Missing />;
  return (
    <div class="lists-ref-view">
      <ListView id={listId} note={line ? (item.entity?.id ?? null) : null} groups={index.groups} me={me} />
    </div>
  );
}
