// The side column: a mini month with dots on busy days, invitations waiting
// for an answer, others' changes and new shares, and the calendars (mine,
// shared with me, and extras) with their colours and switches.
import { useEffect, useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { MonthGrid } from '@kit/datetime';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import type { MenuEntry } from '@kit/menu';
import { TAG_COLORS, toneClass } from '@kit/tokens';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { useCal } from './context';
import type { CalendarInfo } from './context';
import { changeCalendar } from './data';
import { extraKey, BIRTHDAYS } from './extras';
import { spanText } from './format';
import type { Occurrence } from './model/occurrences';
import { cssColor } from './model/colors';
import type { CalendarEvent } from './model/types';
import { answer, download } from './ops';
import { setMyColor, toggleHidden } from './prefs';
import type { Notice } from './notices';

export interface AsideProps {
  readonly calendars: readonly CalendarInfo[];
  readonly hidden: ReadonlySet<string>;
  readonly eventDays: (from: PlainDate, to: PlainDate) => ReadonlySet<string>;
  readonly invitations: readonly Occurrence[];
  readonly notices: readonly Notice[];
  readonly onDismissNotice: (notice: Notice) => void;
  readonly onDismissAll: () => void;
  readonly onOpenNotice: (notice: Notice) => void;
  readonly onNewEvent: () => void;
  readonly onNewCalendar: () => void;
  readonly onEditCalendar: (info: CalendarInfo) => void;
  readonly onImport: () => void;
  readonly onSubscribe: () => void;
  readonly onSettings: () => void;
  readonly birthdays: boolean;
  readonly onBirthdays: (on: boolean) => void;
  readonly allEvents: (info: CalendarInfo) => readonly CalendarEvent[];
  /** With the Planner on: whether to-dos show, and the switch. */
  readonly todos?: boolean;
  readonly onTodos?: (on: boolean) => void;
}

export function Aside(props: Readonly<AsideProps>) {
  const cal = useCal();
  const [month, setMonth] = useState({ year: cal.anchor.year, month: cal.anchor.month });
  useEffect(() => setMonth({ year: cal.anchor.year, month: cal.anchor.month }), [cal.anchor.year, cal.anchor.month]);
  const from = { year: month.year, month: month.month, day: 1 };
  const to = { year: month.year, month: month.month + 1, day: 7 };
  const marked = props.eventDays(from, { year: to.month > 12 ? to.year + 1 : to.year, month: to.month > 12 ? 1 : to.month, day: 7 });
  const groups = new Map<string, CalendarInfo[]>();
  for (const info of props.calendars) {
    const list = groups.get(info.account) ?? [];
    list.push(info);
    groups.set(info.account, list);
  }
  const addMenu: MenuEntry[] = [
    { id: 'new', label: t('calendar.aside.newCalendar'), icon: 'calendar-plus', run: props.onNewCalendar },
    { id: 'subscribe', label: t('calendar.aside.subscribe'), icon: 'link', run: props.onSubscribe },
    { id: 'import', label: t('calendar.aside.import'), icon: 'upload', run: props.onImport },
  ];
  return (
    <nav class="cal-aside" aria-label={t('calendar.aside.label')}>
      {cal.size === 'phone' ? null : (
        <Button variant="primary" icon="plus" block onClick={props.onNewEvent}>
          {t('calendar.newEvent')}
        </Button>
      )}
      <MonthGrid
        month={month}
        onMonthChange={setMonth}
        value={cal.anchor}
        onSelect={(date) => cal.goto(date)}
        today={cal.today}
        weekStart={cal.weekStart}
        locale={cal.locale}
        marked={(date) => marked.has(`${date.year}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`)}
        class="cal-mini"
      />
      {props.invitations.length ? <Invitations list={props.invitations} /> : null}
      {props.notices.length ? (
        <section class="cal-aside-section" aria-labelledby="cal-notices">
          <div class="cal-aside-heading">
            <h2 id="cal-notices">{t('calendar.notices.title')}</h2>
            <Button size="xs" variant="ghost" onClick={props.onDismissAll}>
              {t('calendar.notices.clear')}
            </Button>
          </div>
          <ul class="flex flex-col gap-1">
            {props.notices.slice(0, 8).map((notice) => (
              <li key={notice.key} class="cal-notice">
                <button type="button" class="cal-notice-body" onClick={() => props.onOpenNotice(notice)}>
                  <Icon name={notice.icon} size={16} />
                  <span class="min-w-0 flex-1 text-start text-sm">{notice.text}</span>
                </button>
                <IconButton icon="x" size="xs" variant="ghost" label={t('calendar.notices.dismiss')} onClick={() => props.onDismissNotice(notice)} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {[...groups.entries()].map(([account, list]) => {
        const first = list[0]!;
        return (
          <section key={account} class="cal-aside-section" aria-labelledby={`cal-acc-${account}`}>
            <div class="cal-aside-heading">
              <h2 id={`cal-acc-${account}`}>{first.shared ? first.accountName : t('calendar.aside.mine')}</h2>
              {first.shared ? null : <MenuButton entries={addMenu} label={t('calendar.aside.add')} icon="plus" size="xs" variant="ghost" />}
            </div>
            <ul class="flex flex-col">
              {list.map((info, index) => (
                <CalendarRow key={info.key} info={info} hidden={props.hidden.has(info.key) || info.calendar.isVisible === false} siblings={list} index={index} onEdit={props.onEditCalendar} events={props.allEvents} />
              ))}
            </ul>
          </section>
        );
      })}
      <section class="cal-aside-section" aria-labelledby="cal-extras">
        <div class="cal-aside-heading">
          <h2 id="cal-extras">{t('calendar.aside.other')}</h2>
        </div>
        <ul class="flex flex-col">
          <ExtraRow
            label={t('calendar.extras.birthdays')}
            icon="cake"
            tone="pink"
            on={props.birthdays}
            visible={!props.hidden.has(extraKey(BIRTHDAYS))}
            onToggle={props.onBirthdays}
            onVisible={(visible) => toggleHidden(extraKey(BIRTHDAYS), !visible)}
          />
          {props.onTodos ? <TodosRow on={props.todos === true} onToggle={props.onTodos} /> : null}
        </ul>
      </section>
      <div class="mt-auto flex flex-col gap-1 pt-2">
        <Button size="sm" variant="ghost" icon="settings" onClick={props.onSettings}>
          {t('calendar.settings.title')}
        </Button>
      </div>
    </nav>
  );
}

function Invitations({ list }: Readonly<{ list: readonly Occurrence[] }>) {
  const cal = useCal();
  return (
    <section class="cal-aside-section" aria-labelledby="cal-invites">
      <div class="cal-aside-heading">
        <h2 id="cal-invites">
          {t('calendar.invites.title')} <span class="cal-count">{list.length}</span>
        </h2>
      </div>
      <ul class="flex flex-col gap-2">
        {list.slice(0, 6).map((occurrence) => (
          <li key={occurrence.key} class={`cal-invite ${toneClass(occurrence.tone)}`}>
            <button type="button" class="cal-invite-body" onClick={(event) => cal.open(occurrence, event.currentTarget)}>
              <span class="cal-ev-title">{occurrence.event.title || t('calendar.untitled')}</span>
              <span class="text-fg-muted text-xs">{spanText(occurrence, cal.zone, cal.locale)}</span>
            </button>
            <div class="flex gap-1" role="group" aria-label={t('calendar.rsvp.label')}>
              <Button size="xs" variant="soft" icon="check" onClick={() => answer(occurrence, 'accepted', cal.mine, undefined, 'all')}>
                {t('calendar.rsvp.yes')}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => answer(occurrence, 'tentative', cal.mine, undefined, 'all')}>
                {t('calendar.rsvp.maybe')}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => answer(occurrence, 'declined', cal.mine, undefined, 'all')}>
                {t('calendar.rsvp.no')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CalendarRow({
  info,
  hidden,
  siblings,
  index,
  onEdit,
  events,
}: Readonly<{ info: CalendarInfo; hidden: boolean; siblings: readonly CalendarInfo[]; index: number; onEdit: (info: CalendarInfo) => void; events: AsideProps['allEvents'] }>) {
  const cal = useCal();
  const own = !info.shared;
  const canManage = info.calendar.myRights?.maySetMetadata !== false && own;
  const colors: MenuEntry[] = TAG_COLORS.map((color: TagColor) => ({
    id: `color-${color}`,
    label: t(`calendar.color.${color}`),
    checked: info.tone === color,
    run: () => setColor(info, color),
  }));
  const move = (delta: -1 | 1) => {
    const other = siblings[index + delta];
    if (!other) return;
    const mine = info.calendar.sortOrder ?? index;
    const theirs = other.calendar.sortOrder ?? index + delta;
    const a = mine === theirs ? index + delta : theirs;
    const b = mine === theirs ? index : mine;
    changeCalendar(info.account, { update: { id: info.calendar.id, patch: { sortOrder: a } } }, t('calendar.change.reorder'));
    changeCalendar(other.account, { update: { id: other.calendar.id, patch: { sortOrder: b } } }, t('calendar.change.reorder'));
  };
  let removal: MenuEntry[] = [];
  if (info.shared) removal = [{ id: 'unsubscribe', label: t('calendar.aside.unsubscribe'), icon: 'eye-off', run: () => unsubscribeShared(info) }];
  else if (canManage && !info.calendar.isDefault) removal = [{ id: 'delete', label: t('calendar.aside.delete'), icon: 'trash', danger: true, run: () => deleteCalendar(info) }];
  const entries: MenuEntry[] = [
    { id: 'only', label: t('calendar.aside.showOnly'), icon: 'eye', run: () => showOnly(info, cal.calendars) },
    { id: 'color', label: t('calendar.aside.color'), icon: 'tag', items: colors },
    ...(canManage ? [{ id: 'edit', label: t('calendar.aside.settings'), icon: 'settings', run: () => onEdit(info) }] : []),
    ...(own && !info.calendar.isDefault && info.writeAll ? [{ id: 'default', label: t('calendar.aside.makeDefault'), icon: 'star', run: () => makeDefault(info) }] : []),
    ...(index > 0 ? [{ id: 'up', label: t('calendar.aside.moveUp'), icon: 'chevron-up', run: () => move(-1) }] : []),
    ...(index < siblings.length - 1 ? [{ id: 'down', label: t('calendar.aside.moveDown'), icon: 'chevron-down', run: () => move(1) }] : []),
    { id: 'export', label: t('calendar.aside.export'), icon: 'download', run: () => download(events(info), info.name) },
    { kind: 'separator' },
    ...removal,
  ];
  return (
    <li class={`cal-cal-row ${toneClass(info.tone)}`} data-hidden={hidden ? '' : undefined}>
      <label class="cal-cal-check">
        <input
          type="checkbox"
          class="cal-swatch-check"
          checked={!hidden}
          onChange={(event) => {
            const visible = event.currentTarget.checked;
            if (info.calendar.isVisible === false && visible) changeCalendar(info.account, { update: { id: info.calendar.id, patch: { isVisible: true } } }, t('calendar.change.show'));
            toggleHidden(info.key, !visible);
          }}
        />
        <span class="min-w-0 flex-1 truncate">{info.name}</span>
        {info.calendar.isDefault && !info.shared ? <span class="sr-only">{t('calendar.aside.default')}</span> : null}
      </label>
      {info.calendar.isDefault && !info.shared ? <Icon name="star" size={12} class="text-fg-muted" label={t('calendar.aside.default')} /> : null}
      <MenuButton entries={entries} label={t('calendar.aside.calendarMenu', { name: info.name })} icon="more-vertical" size="xs" variant="ghost" class="cal-cal-menu" />
    </li>
  );
}

function ExtraRow({
  label,
  icon,
  tone,
  on,
  visible,
  onToggle,
  onVisible,
}: Readonly<{ label: string; icon: string; tone: TagColor; on: boolean; visible: boolean; onToggle: (on: boolean) => void; onVisible: (visible: boolean) => void }>) {
  return (
    <li class={`cal-cal-row ${toneClass(tone)}`} data-hidden={on && visible ? undefined : ''}>
      <label class="cal-cal-check">
        <input
          type="checkbox"
          class="cal-swatch-check"
          checked={on && visible}
          onChange={(event) => {
            const checked = event.currentTarget.checked;
            if (!on) onToggle(checked);
            else onVisible(checked);
          }}
        />
        <Icon name={icon} size={14} />
        <span class="min-w-0 flex-1 truncate">{label}</span>
      </label>
      {on ? <IconButton icon="x" size="xs" variant="ghost" label={t('calendar.extras.remove', { name: label })} onClick={() => onToggle(false)} class="cal-cal-menu" /> : null}
    </li>
  );
}

/** "Show to-dos": the Planner's tasks on their days (a switch for this calendar screen). */
function TodosRow({ on, onToggle }: Readonly<{ on: boolean; onToggle: (on: boolean) => void }>) {
  return (
    <li class={`cal-cal-row ${toneClass('neutral')}`} data-hidden={on ? undefined : ''}>
      <label class="cal-cal-check">
        <input type="checkbox" class="cal-swatch-check" checked={on} onChange={(event) => onToggle(event.currentTarget.checked)} />
        <Icon name="list-checks" size={14} />
        <span class="min-w-0 flex-1 truncate">{t('calendar.todo.show')}</span>
      </label>
    </li>
  );
}

function setColor(info: CalendarInfo, color: TagColor) {
  if (info.shared || info.calendar.myRights?.maySetMetadata === false) {
    setMyColor(info.key, color);
    return;
  }
  setMyColor(info.key, null);
  changeCalendar(info.account, { update: { id: info.calendar.id, patch: { color: cssColor(color) } } }, t('calendar.change.color'));
}

function showOnly(info: CalendarInfo, all: ReadonlyMap<string, CalendarInfo>) {
  for (const other of all.values()) toggleHidden(other.key, other.key !== info.key);
}

function makeDefault(info: CalendarInfo) {
  changeCalendar(info.account, { update: { id: info.calendar.id, patch: {} }, args: { onSuccessSetIsDefault: info.calendar.id } }, t('calendar.change.default'));
}

async function unsubscribeShared(info: CalendarInfo) {
  const ok = await confirmDialog({ title: t('calendar.aside.unsubscribeTitle', { name: info.name }), body: t('calendar.aside.unsubscribeBody'), confirmLabel: t('calendar.aside.unsubscribe') });
  if (ok) changeCalendar(info.account, { update: { id: info.calendar.id, patch: { isSubscribed: false } } }, t('calendar.change.unsubscribe'));
}

async function deleteCalendar(info: CalendarInfo) {
  const typed = await promptDialog({
    title: t('calendar.aside.deleteTitle', { name: info.name }),
    body: t('calendar.aside.deleteBody'),
    label: t('calendar.aside.deleteLabel'),
    confirmLabel: t('calendar.aside.delete'),
    validate: (text) => (text.trim() === info.name.trim() ? null : t('calendar.aside.deleteMismatch')),
  });
  if (typed === null) return;
  changeCalendar(info.account, { destroy: info.calendar.id }, t('calendar.change.deleteCalendar'));
}
