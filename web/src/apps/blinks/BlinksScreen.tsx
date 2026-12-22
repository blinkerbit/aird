// /blinks: everyone's rings (unseen first, then seen, muted last) and your
// own blinks with "Seen by n". ?new=1 opens the composer, ?by=<username>
// that person's blinks.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { useEngine, useQuery, useRow } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { useLongPress } from '@kit/gestures';
import { Icon } from '@kit/icons';
import { MenuButton, useContextMenu, type MenuEntry } from '@kit/menu';
import { EmptyState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t, useMe } from '@shell';
import { blinksApi } from './data/api';
import { orderRings, playOn, ringLook } from './data/rings';
import { RINGS_WHERE, type Blink, type RingRecord } from './source/wire';
import { registerBlinkIcons } from './ui/icons';
import { ago, openViewer } from './ui/Viewer';
import { openComposer } from './ui/Composer';
import { useOpened } from './ui/opened';

function ringMenu(ring: RingRecord, refresh: () => void): MenuEntry[] {
  return [
    {
      id: 'mute',
      label: t(ring.muted ? 'blinks.action.unmute' : 'blinks.action.mute'),
      icon: ring.muted ? 'bell' : 'bell-off',
      run: async () => {
        await blinksApi.mute(ring.username, !ring.muted);
        toast({ message: t(ring.muted ? 'blinks.muted.off' : 'blinks.muted.on', { name: ring.name || ring.username }), tone: 'success' });
        refresh();
      },
    },
  ];
}

function RingTile({ ring, onOpen, refresh }: Readonly<{ ring: RingRecord; onOpen: (ring: RingRecord) => void; refresh: () => void }>) {
  const menu = useContextMenu();
  const press = useLongPress<HTMLDivElement>((point) => menu.openAt(point, ringMenu(ring, refresh), t('blinks.ring.menu', { name: ring.name })));
  const look = ringLook(ring);
  const label = look === 'new' ? t('blinks.ring.openNew', { name: ring.name, count: ring.unseen }) : t('blinks.ring.open', { name: ring.name });
  return (
    <li class={`blinks-tile ${ring.muted ? 'blinks-tile-muted' : ''}`}>
      <div class="blinks-tile-main" {...press}>
        <button type="button" class="blinks-tile-open" aria-label={label} onClick={() => onOpen(ring)}>
          <Avatar person={{ username: ring.username, name: ring.name, avatarUrl: ring.avatarUrl }} size={56} label="" {...(look ? { ring: look } : {})} />
          <span class="blinks-tile-name">{ring.name || ring.username}</span>
          <span class="blinks-tile-sub">{ring.muted ? t('blinks.ring.muted') : ago(ring.latestAt)}</span>
        </button>
        <MenuButton entries={ringMenu(ring, refresh)} label={t('blinks.ring.menu', { name: ring.name })} icon="more-vertical" variant="ghost" size="xs" class="blinks-tile-more" />
      </div>
      {menu.element}
    </li>
  );
}

const nothing = () => undefined;

function MineCard({ blink: given, onOpen }: Readonly<{ blink: Blink; onOpen: () => void }>) {
  // End to end: the text and picture opened here (ui/opened.tsx; a video's poster frame only); plain blinks as they came.
  const blink = useOpened(given, nothing, false);
  let face;
  if (blink.kind === 'text') {
    face = (
      <span class={`blinks-mine-face blinks-card blinks-bg-${blink.bg ?? 0} blinks-font-${blink.font ?? 0}`}>
        <span class="blinks-mine-text">{blink.text}</span>
      </span>
    );
  } else {
    const picture = blink.kind === 'video' ? blink.thumbUrl : blink.mediaUrl;
    face = (
      <span class="blinks-mine-face">
        {picture ? <img src={picture} alt="" loading="lazy" /> : null}
        {blink.kind === 'video' ? <Icon name="play" size={18} class="blinks-mine-play" /> : null}
      </span>
    );
  }
  return (
    <li>
      <button type="button" class="blinks-mine-card" onClick={onOpen} aria-label={t('blinks.page.openMine', { when: ago(blink.createdAt), seen: t('blinks.seenBy', { count: blink.views ?? 0 }) })}>
        {face}
        <span class="blinks-mine-meta">
          <Icon name="eye" size={14} />
          <span>{t('blinks.seenBy', { count: blink.views ?? 0 })}</span>
        </span>
        <span class="blinks-mine-when">{ago(blink.createdAt)}</span>
      </button>
    </li>
  );
}

export default function BlinksScreen({ query }: Readonly<RouteProps>) {
  registerBlinkIcons();
  const me = useMe()?.user.username ?? '';
  const engine = useEngine();
  const rings = useQuery({ ...RINGS_WHERE, pageSize: 200 });
  const mine = useRow<RingRecord>(RINGS_WHERE, me || undefined);
  const [own, setOwn] = useState<readonly Blink[] | null>(null);
  const handled = useRef('');
  const refresh = () => rings.refresh();

  // Your own blinks, again whenever your ring changes (posted, deleted, seen).
  const mineKey = mine ? `${mine.count}:${mine.latestAt}:${mine.views ?? 0}` : 'none';
  useEffect(() => {
    if (!me) return;
    let cancelled = false;
    if (!mine) {
      setOwn([]);
      return;
    }
    blinksApi.listOf(me).then(
      (reply) => {
        if (!cancelled) setOwn(reply.blinks);
      },
      () => {
        if (!cancelled) setOwn([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [me, mineKey]);

  // Reading each row's signal here re-renders the page when a ring changes.
  const records = rings.ids.flatMap((id) => {
    const ring = id ? engine.record<RingRecord>(RINGS_WHERE, id).value : null;
    return ring ? [ring] : [];
  });

  const watch = async (people: readonly string[], startId?: string) => {
    await openViewer({ people, ...(startId ? { startId } : {}), onChange: refresh });
    refresh();
  };
  const openRing = (ring: RingRecord) => void watch([ring.username, ...playOn(records, ring.username)]);
  const compose = async () => {
    const posted = await openComposer();
    if (posted) refresh();
  };

  // ?new=1 and ?by= open once, then leave the address.
  useEffect(() => {
    const key = `${query['new'] ?? ''}|${query['by'] ?? ''}`;
    if (key === '|' || handled.current === key) return;
    handled.current = key;
    navigate('/blinks', { replace: true });
    if (query['new']) void compose();
    else if (query['by']) void watch([query['by']]);
  }, [query['new'], query['by']]);

  const others = orderRings(records.filter((ring) => !ring.mine));
  let list;
  if (rings.status === 'loading' && !rings.ids.length) {
    list = (
      <div class="blinks-loading" aria-busy="true">
        <Skeleton avatar lines={1} />
        <Skeleton avatar lines={1} />
      </div>
    );
  } else if (!others.length) {
    list = <EmptyState icon="sparkles" title={t('blinks.page.none')} body={t('blinks.page.noneBody')} />;
  } else {
    list = (
      <ul class="blinks-grid" aria-label={t('blinks.page.rings')}>
        {others.map((ring) => (
          <RingTile key={ring.id} ring={ring} onOpen={openRing} refresh={refresh} />
        ))}
      </ul>
    );
  }

  return (
    <section class="blinks-screen">
      <header class="blinks-head">
        <h1 class="blinks-title">{t('blinks.title')}</h1>
        <Button variant="primary" icon="plus" onClick={compose}>
          {t('blinks.action.post')}
        </Button>
      </header>
      <section class="blinks-section" aria-labelledby="blinks-mine-title">
        <h2 id="blinks-mine-title" class="blinks-section-title">
          {t('blinks.page.yours')}
        </h2>
        {own === null && me ? <Skeleton lines={1} /> : null}
        {own?.length ? (
          <ul class="blinks-mine">
            {own.map((blink) => (
              <MineCard key={blink.id} blink={blink} onOpen={() => void watch([me], blink.id)} />
            ))}
          </ul>
        ) : null}
        {own && !own.length ? (
          <button type="button" class="blinks-add" onClick={() => void compose()}>
            <span class="blinks-add-plus" aria-hidden="true">
              <Icon name="plus" size={20} />
            </span>
            <span>{t('blinks.page.yoursNone')}</span>
          </button>
        ) : null}
      </section>
      <section class="blinks-section" aria-labelledby="blinks-all-title">
        <h2 id="blinks-all-title" class="blinks-section-title">
          {t('blinks.page.rings')}
        </h2>
        {list}
      </section>
    </section>
  );
}
