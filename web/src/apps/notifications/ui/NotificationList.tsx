// The notifications list, used beside the screen (the bell's panel) and as
// the /notifications page: filters, Today / Yesterday / Earlier, Mark all
// read, and per item Mark as read and Turn off for this list (or meeting…).
// A click opens the item and marks it read. Live updates fetch the first page
// again without moving what you are looking at.
import type { ComponentChildren, TargetedMouseEvent } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout/breakpoint';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { closePanel, navigate, openLink, t } from '@shell';
import { fetchMuted, fetchPage, FILTERS, markRead, setMuted, type NotificationFilter, type NotificationItem } from '../data/api';
import { actorNames, fullTime, groupByDay, isSecurityKind, kindIcon, kindLabel, muteTarget, whenText, type DaySection } from '../data/format';
import { appendOlder, firstPage, LOADING, mergeFresh, withoutRead, withRead, type Listing } from '../data/listing';
import { openSealed, shownText } from '../data/sealed';
import { changes, refreshUnread, setUnread, unread } from '../data/store';
import { captureAnchor, restoreAnchor, type ScrollAnchor } from './anchor';

export type ListMode = 'panel' | 'page';

/** The side panel's key (the frame opens it with the same key). */
export const PANEL_KEY = 'notifications';
const CLOCK_MS = 60_000;

function modified(event: MouseEvent): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

function Visual({ item }: Readonly<{ item: NotificationItem }>) {
  const icon = kindIcon(item.kind);
  const shown = item.actors.slice(0, 2);
  if (!shown.length) {
    return (
      <span class="notif-visual">
        <span class="notif-icon">
          <Icon name={icon} size={18} />
        </span>
      </span>
    );
  }
  const extra = Math.max(0, item.actorCount - shown.length);
  return (
    <span class="notif-visual">
      <span class="notif-actors" data-stack={shown.length > 1 || extra > 0 ? '' : undefined}>
        {shown.map((actor) => (
          <Avatar
            key={actor.username || actor.name}
            person={{ username: actor.username, name: actor.name, ...(actor.username ? { avatarUrl: `/api/avatar/${encodeURIComponent(actor.username)}` } : {}) }}
            size={shown.length > 1 || extra > 0 ? 28 : 36}
            label=""
          />
        ))}
        {extra > 0 ? (
          <span class="notif-more" aria-hidden="true">
            +{extra}
          </span>
        ) : null}
      </span>
      <span class="notif-kind" title={kindLabel(item.kind) || undefined}>
        <Icon name={icon} size={12} />
      </span>
      <span class="sr-only">{actorNames(item)}</span>
    </span>
  );
}

interface RowProps {
  readonly item: NotificationItem;
  readonly now: number;
  readonly muted: boolean;
  readonly entries: readonly MenuEntry[];
  readonly onOpen: (item: NotificationItem, inPlace: boolean) => void;
}

function Row({ item, now, muted, entries, onOpen }: RowProps) {
  const isUnread = item.readAt === null;
  // End-to-end items show the fallback until this device opens their text (data/sealed.ts).
  const shown = shownText(item);
  const title = shown.title || t('notifications.untitled');
  return (
    <li class="notif-row" data-id={item.id} data-unread={isUnread ? '' : undefined} data-sealed={shown.sealed ?? undefined}>
      <a
        class="notif-main"
        href={shown.url}
        onClick={(event: TargetedMouseEvent<HTMLAnchorElement>) => {
          // A new tab or window opens it too: mark it read, and leave the browser the rest.
          if (modified(event)) {
            onOpen(item, false);
            return;
          }
          event.preventDefault();
          onOpen(item, true);
        }}
        onAuxClick={(event: TargetedMouseEvent<HTMLAnchorElement>) => {
          if (event.button === 1) onOpen(item, false);
        }}
      >
        <Visual item={item} />
        <span class="notif-text">
          <span class="notif-head">
            <span class="notif-title">{title}</span>
            {item.count > 1 ? <span class="notif-count">{t('notifications.updates', { count: item.count })}</span> : null}
          </span>
          {shown.body ? <span class="notif-body">{shown.body}</span> : null}
        </span>
        <span class="notif-meta">
          <time class="notif-time" dateTime={new Date(item.updatedAt).toISOString()} title={fullTime(item.updatedAt)}>
            {whenText(item.updatedAt, now)}
          </time>
          <span class="notif-marks">
            {shown.sealed ? (
              <Icon
                name="lock"
                size={13}
                label={shown.sealed === 'locked' ? t('notifications.e2e.locked') : t('notifications.e2e.on')}
                class="notif-e2e"
              />
            ) : null}
            {muted ? <Icon name="bell-off" size={14} label={t('notifications.mutedMark')} class="notif-muted" /> : null}
            {isUnread ? (
              <span class="notif-dot">
                <span class="sr-only">{t('notifications.unread')}</span>
              </span>
            ) : null}
          </span>
        </span>
      </a>
      {entries.length ? (
        <MenuButton entries={entries} label={t('notifications.menu', { title })} variant="ghost" size="sm" placement="bottom-end" class="notif-menu" />
      ) : (
        <span class="notif-menu-space" aria-hidden="true" />
      )}
    </li>
  );
}

const FILTER_ICONS: Readonly<Record<NotificationFilter, IconName>> = {
  all: 'bell',
  mentions: 'at-sign',
  lists: 'list-checks',
  meetings: 'video',
  calendar: 'calendar-days',
};

function Empty({ filter, onShowAll }: Readonly<{ filter: NotificationFilter; onShowAll: () => void }>) {
  if (filter === 'all') {
    return (
      <EmptyState
        icon="bell"
        title={t('notifications.empty.title')}
        body={t('notifications.empty.body')}
        action={
          <Button variant="soft" size="sm" icon="settings" onClick={() => navigate('/profile/notifications')}>
            {t('notifications.empty.settings')}
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={FILTER_ICONS[filter]}
      title={t(`notifications.emptyFilter.${filter}`)}
      action={
        <Button variant="ghost" size="sm" onClick={onShowAll}>
          {t('notifications.showAll')}
        </Button>
      }
    />
  );
}

function Days({ sections, level, render }: Readonly<{ sections: readonly DaySection[]; level: 2 | 3; render: (item: NotificationItem) => ComponentChildren }>) {
  const base = useId();
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <>
      {sections.map((section) => (
        <section key={section.day} class="notif-day" aria-labelledby={`${base}-${section.day}`}>
          <Heading id={`${base}-${section.day}`} class="notif-day-title">
            {t(`notifications.day.${section.day}`)}
          </Heading>
          <ul class="notif-items">{section.items.map(render)}</ul>
        </section>
      ))}
    </>
  );
}

export function NotificationList({ mode }: Readonly<{ mode: ListMode }>) {
  const [filter, setFilter] = useState<NotificationFilter>('all');
  const [listing, setListing] = useState<Listing>(LOADING);
  const [older, setOlder] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [muted, setMutedGroups] = useState<ReadonlySet<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());
  const size = useBreakpoint();
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<ScrollAnchor | null>(null);
  const request = useRef(0);
  const shown = useRef(listing);
  shown.current = listing;
  const filterNow = useRef(filter);
  filterNow.current = filter;
  const tick = changes.value;
  const firstTick = useRef(tick);

  // `keep`: a live update; fold the fresh first page into what is shown, at the same scroll place.
  const loadFirst = async (keep: boolean) => {
    request.current += 1;
    const asked = request.current;
    if (!keep) setListing(LOADING);
    try {
      const page = await fetchPage(filter);
      if (asked !== request.current) return;
      setUnread(page.unread);
      if (keep) anchor.current = captureAnchor(scroller.current);
      setListing(keep ? mergeFresh(shown.current, page) : firstPage(page));
      setNow(Date.now());
    } catch {
      if (asked !== request.current) return;
      // A failed live refresh keeps what is shown; a failed first load says so.
      if (!keep) setListing({ ...LOADING, status: 'error' });
    }
  };

  useEffect(() => {
    setOlder('idle');
    void loadFirst(false);
  }, [filter]);

  useEffect(() => {
    if (tick === firstTick.current) return;
    firstTick.current = tick;
    void loadFirst(shown.current.status === 'ready');
  }, [tick]);

  useLayoutEffect(() => {
    restoreAnchor(scroller.current, anchor.current);
    anchor.current = null;
  }, [listing]);

  useEffect(() => {
    if (listing.items.some((item) => item.e2e)) void openSealed(listing.items);
  }, [listing]);

  useEffect(() => {
    fetchMuted().then(
      (groups) => setMutedGroups(new Set(groups)),
      () => undefined,
    );
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(clock);
  }, []);

  const showOlder = async () => {
    const cursor = shown.current.next;
    if (!cursor || older === 'busy') return;
    const forFilter = filter;
    setOlder('busy');
    try {
      const page = await fetchPage(forFilter, cursor);
      if (forFilter !== filterNow.current) return;
      setListing((was) => appendOlder(was, page));
      setUnread(page.unread);
      setOlder('idle');
    } catch {
      setOlder('failed');
    }
  };

  const readItems = async (ids: readonly string[]) => {
    const at = Date.now();
    const wanted = new Set(ids);
    const fresh = shown.current.items.filter((item) => wanted.has(item.id) && item.readAt === null).length;
    if (!fresh) return;
    setListing((was) => withRead(was, wanted, at));
    setUnread(unread.value - fresh);
    try {
      setUnread(await markRead({ ids: [...ids] }));
    } catch {
      setListing((was) => withoutRead(was, at));
      void refreshUnread();
      toast({ message: t('notifications.readFailed'), tone: 'error' });
    }
  };

  const readAll = async () => {
    const at = Date.now();
    const before = unread.value;
    setListing((was) => withRead(was, 'all', at));
    setUnread(0);
    try {
      setUnread(await markRead({ all: true }));
    } catch (error) {
      setListing((was) => withoutRead(was, at));
      setUnread(before);
      throw error;
    }
  };

  const toggleMute = async (item: NotificationItem) => {
    const off = !muted.has(item.group);
    const groups = await setMuted(item.group, off);
    setMutedGroups(new Set(groups));
    toast({
      message: off ? t(`notifications.mutedToast.${muteTarget(item.kind)}`) : t('notifications.unmutedToast'),
      tone: 'success',
    });
  };

  const open = (item: NotificationItem, inPlace: boolean) => {
    if (item.readAt === null) void readItems([item.id]);
    if (!inPlace) return;
    const url = shownText(item).url;
    if (mode === 'page') {
      navigate(url);
      return;
    }
    // Beside the screen on a desktop the list stays for the next item; over the screen (tablets) it gets out of the way.
    if (size !== 'desktop') closePanel(PANEL_KEY);
    openLink(url);
  };

  const entriesFor = (item: NotificationItem): MenuEntry[] => {
    const entries: MenuEntry[] = [];
    if (item.readAt === null) entries.push({ id: 'read', label: t('notifications.markRead'), icon: 'check', run: () => readItems([item.id]) });
    // Security alerts (a new device, a reset) can't be turned off here.
    if (item.group && !isSecurityKind(item.kind)) {
      const isMuted = muted.has(item.group);
      entries.push({
        id: 'mute',
        label: isMuted ? t('notifications.unmute') : t(`notifications.mute.${muteTarget(item.kind)}`),
        icon: isMuted ? 'bell' : 'bell-off',
        run: () => toggleMute(item),
      });
    }
    return entries;
  };

  const openFullPage = () => {
    closePanel(PANEL_KEY);
    navigate('/notifications');
  };

  let body: ComponentChildren;
  if (listing.status === 'loading') {
    body = (
      <div aria-busy="true" aria-label={t('notifications.loading')}>
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} lines={2} avatar />
        ))}
      </div>
    );
  } else if (listing.status === 'error') {
    body = <ErrorState title={t('notifications.loadFailed')} onRetry={() => loadFirst(false)} />;
  } else if (!listing.items.length) {
    body = <Empty filter={filter} onShowAll={() => setFilter('all')} />;
  } else {
    body = (
      <>
        <Days
          sections={groupByDay(listing.items, now)}
          level={mode === 'page' ? 2 : 3}
          render={(item) => <Row key={item.id} item={item} now={now} muted={muted.has(item.group)} entries={entriesFor(item)} onOpen={open} />}
        />
        {listing.next ? (
          <div class="notif-older">
            <Button variant="ghost" size="sm" busy={older === 'busy'} onClick={() => showOlder()}>
              {older === 'failed' ? t('notifications.olderFailed') : t('notifications.older')}
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div class="notif" data-mode={mode}>
      <div class="notif-toolbar">
        <div class="notif-filters" role="group" aria-label={t('notifications.filters')}>
          {FILTERS.map((id) => (
            <Chip key={id} size="sm" label={t(`notifications.filter.${id}`)} selected={filter === id} onClick={() => setFilter(id)} />
          ))}
        </div>
        <div class="notif-actions">
          <Button
            variant="ghost"
            size="sm"
            icon="check"
            disabled={unread.value === 0}
            onClick={readAll}
            onError={() => toast({ message: t('notifications.readFailed'), tone: 'error' })}
          >
            {t('notifications.markAllRead')}
          </Button>
          {mode === 'panel' ? (
            <Button variant="ghost" size="sm" iconRight="arrow-right" onClick={openFullPage}>
              {t('notifications.openFullPage')}
            </Button>
          ) : null}
        </div>
      </div>
      <div ref={scroller} class="notif-scroll">
        {body}
      </div>
    </div>
  );
}
