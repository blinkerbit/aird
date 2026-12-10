// The bar above the views: Today, back and forward, the range shown, the view
// picker, and (on small screens) the button that opens the side column.
import { Button, IconButton } from '@kit/button';
import { MenuButton } from '@kit/menu';
import type { MenuEntry } from '@kit/menu';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { useCal } from './context';
import { rangeTitle, shortTitle, VIEW_KEYS, VIEWS } from './range';
import type { View } from './range';

export interface ToolbarProps {
  readonly days: readonly PlainDate[];
  readonly onView: (view: View) => void;
  readonly onStep: (direction: -1 | 1) => void;
  readonly onToday: () => void;
  readonly onAside: () => void;
  readonly asideOpen: boolean;
  readonly onPrint: () => void;
  readonly onSettings: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly loading: boolean;
}

export function Toolbar(props: Readonly<ToolbarProps>) {
  const cal = useCal();
  const sideLabel = props.asideOpen ? t('calendar.toolbar.hideSide') : t('calendar.toolbar.showSide');
  const phone = cal.size === 'phone';
  const title = phone ? shortTitle(cal.view, cal.anchor, cal.locale) : rangeTitle(cal.view, props.days, cal.anchor, cal.locale);
  const viewEntries: MenuEntry[] = VIEWS.map((view) => ({
    id: `view-${view}`,
    label: t(`calendar.view.${view}`),
    checked: view === cal.view,
    shortcut: VIEW_KEYS[view]?.toUpperCase(),
    run: () => props.onView(view),
  }));
  const more: MenuEntry[] = [
    { id: 'refresh', label: t('calendar.toolbar.refresh'), icon: 'refresh', run: () => void props.onRefresh() },
    { id: 'print', label: t('calendar.toolbar.print'), icon: 'printer', run: props.onPrint },
    { id: 'settings', label: t('calendar.settings.title'), icon: 'settings', run: props.onSettings },
  ];
  const showsToday = props.days.some((day) => day.year === cal.today.year && day.month === cal.today.month && day.day === cal.today.day);
  return (
    <div class="cal-toolbar" role="toolbar" aria-label={t('calendar.toolbar.label')}>
      <IconButton
        icon={cal.size === 'desktop' ? 'panel-left' : 'menu'}
        label={cal.size === 'desktop' ? sideLabel : t('calendar.toolbar.calendars')}
        pressed={cal.size === 'desktop' ? props.asideOpen : undefined}
        variant="ghost"
        size="sm"
        onClick={props.onAside}
      />
      <Button size="sm" variant="secondary" onClick={props.onToday} aria-current={showsToday ? 'date' : undefined} title={t('calendar.toolbar.todayHint')}>
        {t('calendar.toolbar.today')}
      </Button>
      <div class="flex items-center" role="group" aria-label={t('calendar.toolbar.move')}>
        <IconButton icon="chevron-left" size="sm" variant="ghost" label={t(`calendar.nav.prev.${cal.view}`)} shortcut="K" onClick={() => props.onStep(-1)} />
        <IconButton icon="chevron-right" size="sm" variant="ghost" label={t(`calendar.nav.next.${cal.view}`)} shortcut="J" onClick={() => props.onStep(1)} />
      </div>
      <h2 class="cal-range" aria-live="polite">
        {title}
      </h2>
      {props.loading ? <span class="cal-loading" role="status" aria-label={t('calendar.loading')} /> : null}
      <div class="ms-auto flex items-center gap-1">
        <MenuButton entries={viewEntries} label={t('calendar.toolbar.view')} size="sm" variant="secondary" class="cal-view-button">
          {t(`calendar.view.${cal.view}`)}
        </MenuButton>
        {phone ? (
          <MenuButton entries={more} label={t('calendar.toolbar.more')} icon="more-vertical" size="sm" variant="ghost" />
        ) : (
          <>
            <IconButton icon="refresh" size="sm" variant="ghost" label={t('calendar.toolbar.refresh')} onClick={props.onRefresh} />
            <IconButton icon="printer" size="sm" variant="ghost" label={t('calendar.toolbar.print')} onClick={props.onPrint} />
            <IconButton icon="settings" size="sm" variant="ghost" label={t('calendar.settings.title')} onClick={props.onSettings} />
          </>
        )}
      </div>
    </div>
  );
}
