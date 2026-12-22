// Blinks in Chat: the header's "Add a blink" button, the slim "new blinks"
// line above the conversation list (only while there is something new, or
// your own blinks are up), and rings on the avatars of people with blinks
// (list rows, a direct chat's header).
// The rings come from the engine source 'blinks' (BlinkRing records, id =
// username); opening, posting and muting run the Blinks section's actions,
// so nothing here imports that section. Only for people who may use Blinks:
// for everyone else these render the plain avatar, or nothing.
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { actionContext, runActionById } from '@actions';
import type { EntityRef } from '@contracts/wire.generated';
import { useEngine, useQuery, useRecord, useRow } from '@engine';
import { Avatar, type AvatarRing } from '@kit/avatar';
import { IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { motionMs } from '@kit/motion';
import { t, useMe } from '@shell';

/** Where the engine keeps rings (the Blinks section's source). */
export const BLINK_RINGS = {
  source: 'blinks',
  account: 'me',
  type: 'BlinkRing',
} as const;

/** What Chat reads of a ring record. */
export interface BlinkRingRow {
  readonly id: string;
  readonly username: string;
  readonly name: string;
  readonly avatarUrl: string;
  readonly count: number;
  readonly unseen: number;
  readonly seenAll: boolean;
  readonly muted: boolean;
  readonly mine: boolean;
  readonly [key: string]: unknown;
}

type Person = {
  readonly username: string;
  readonly name: string;
  readonly avatarUrl?: string;
};

/** Whether this person may use Blinks now. */
export function useBlinksOn(): boolean {
  return useMe()?.plugins['blinks'] === true;
}

/** Coloured when there is something new (and not muted), grey otherwise; none without blinks. */
export function ringOf(ring: BlinkRingRow | null | undefined): AvatarRing | undefined {
  if (!ring || ring.count <= 0) return undefined;
  if (ring.mine) return 'seen';
  return !ring.seenAll && !ring.muted ? 'new' : 'seen';
}

const ref = (username: string, verb: 'open' | 'post'): EntityRef => ({
  kind: 'person',
  id: username,
  url: `/blinks?${verb}=1`,
});

/** Watch these people's blinks, the first first (Blinks' viewer). */
export function openBlinks(people: readonly string[]): Promise<boolean> {
  if (!people.length) return Promise.resolve(false);
  return runActionById('blinks.open', {
    ...actionContext.value,
    selection: people.map((username) => ref(username, 'open')),
  });
}

function postBlink(me: string): Promise<boolean> {
  return runActionById('blinks.post', {
    ...actionContext.value,
    selection: [ref(me, 'post')],
  });
}

// ── The line ─────────────────────────────────────────────────────────────

/** How many faces the line stacks before "+N". */
const MOST = 3;

/**
 * "New blinks from Ben", "… from Ben and Cleo", "… from Ben, Cleo and 2
 * others": first names, so the line fits a phone.
 */
export function newFromText(fresh: readonly BlinkRingRow[]): string {
  const name = firstName;
  const [a, b] = fresh;
  if (!a) return '';
  if (!b) return t('chat.blinks.newFrom1', { a: name(a), count: a.unseen });
  if (fresh.length === 2) return t('chat.blinks.newFrom2', { a: name(a), b: name(b) });
  return t('chat.blinks.newFromMany', {
    a: name(a),
    b: name(b),
    count: fresh.length - 2,
  });
}

/** Keeps the last thing shown for the fold's length after it goes, so it can fold away. */
function useFold<T>(value: T | null): { shown: T | null; closing: boolean } {
  const last = useRef<T | null>(value);
  const [, setGone] = useState(0);
  if (value !== null) last.current = value;
  const open = value !== null;
  useEffect(() => {
    if (open || last.current === null) return;
    const done = () => {
      last.current = null;
      setGone((n) => n + 1);
    };
    const ms = motionMs('medium');
    if (!ms) {
      done();
      return;
    }
    const timer = setTimeout(done, ms);
    return () => clearTimeout(timer);
  }, [open]);
  return { shown: last.current, closing: !open && last.current !== null };
}

interface LineData {
  readonly fresh: readonly BlinkRingRow[];
  /** People whose blinks you have watched all of: still there, greyed out, until they expire. */
  readonly seen: readonly BlinkRingRow[];
  readonly own: BlinkRingRow | null;
  readonly me: Person;
}

const firstName = (ring: BlinkRingRow) => (ring.name || '').trim().split(/\s+/)[0] || ring.username;

function SeenRow({ seen, refresh }: Readonly<{ seen: readonly BlinkRingRow[]; refresh: () => void }>) {
  const watch = async (ring: BlinkRingRow) => {
    await openBlinks([ring.username]);
    refresh();
  };
  return (
    <div class="chat-blinks-seen" role="group" aria-label={t('chat.blinks.watched')}>
      {seen.map((ring) => (
        <button
          key={ring.id}
          type="button"
          class="chat-blinks-seen-one"
          aria-label={t('chat.blinks.open', {
            name: ring.name || ring.username,
          })}
          title={t('chat.blinks.open', { name: ring.name || ring.username })}
          onClick={() => void watch(ring)}
        >
          <Avatar
            person={{
              username: ring.username,
              name: ring.name,
              avatarUrl: ring.avatarUrl,
            }}
            size={26}
            label=""
            ring="seen"
          />
          <span class="chat-blinks-seen-name">{firstName(ring)}</span>
        </button>
      ))}
    </div>
  );
}

function LineBody({ fresh, seen, own, me, refresh }: Readonly<LineData & { refresh: () => void }>) {
  const shown = fresh.slice(0, MOST);
  const rest = fresh.length - shown.length;
  const views = Number(own?.['views'] ?? 0);
  const watch = async () => {
    await openBlinks(fresh.map((ring) => ring.username));
    refresh();
  };
  const mine = async () => {
    await openBlinks([me.username]);
    refresh();
  };
  const top = fresh.length || own;
  return (
    <>
      {top ? (
        <div class="chat-blinks-line" role="group" aria-label={t('chat.blinks.line')}>
          {fresh.length ? (
            <button type="button" class="chat-blinks-new" onClick={() => void watch()}>
              <span class="chat-blinks-stack" aria-hidden="true">
                {shown.map((ring) => (
                  <Avatar
                    key={ring.id}
                    person={{
                      username: ring.username,
                      name: ring.name,
                      avatarUrl: ring.avatarUrl,
                    }}
                    size={20}
                    label=""
                    ring="new"
                  />
                ))}
                {rest > 0 ? <span class="kit-avatar kit-tone-neutral chat-blinks-more">+{rest}</span> : null}
              </span>
              <span class="chat-blinks-text">{newFromText(fresh)}</span>
              <Icon name="chevron-right" size={14} class="chat-blinks-go" />
            </button>
          ) : null}
          {own ? (
            <button
              type="button"
              class={`chat-blinks-own ${fresh.length ? '' : 'chat-blinks-own-alone'}`}
              aria-label={t('chat.blinks.yours', { count: views })}
              title={t('chat.blinks.yours', { count: views })}
              onClick={() => void mine()}
            >
              <Avatar person={me} size={20} label="" ring="seen" />
              {fresh.length ? null : <span class="chat-blinks-text">{t('chat.blinks.yoursShort')}</span>}
              <span class="chat-blinks-views" aria-hidden="true">
                <Icon name="eye" size={13} />
                {views}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
      {seen.length ? <SeenRow seen={seen} refresh={refresh} /> : null}
    </>
  );
}

function Line() {
  const who = useMe()?.user;
  const engine = useEngine();
  // Also what rings the chat rows' avatars: a row never asks the server itself.
  const rings = useQuery({ ...BLINK_RINGS, pageSize: 100 });
  const refresh = () => rings.refresh();
  const records = rings.ids.flatMap((id) => {
    const row = id ? engine.record<BlinkRingRow>(BLINK_RINGS, id).value : null;
    return row ? [row] : [];
  });
  // The server's order: unseen newest first. Seen and muted people keep their
  // rings on the chat rows (and in Blinks), not here.
  const fresh = records.filter((row) => !row.mine && !row.muted && !row.seenAll && row.unseen > 0);
  const own = records.find((row) => row.mine && row.count > 0) ?? null;
  // Watched all of them: they stay in reach, greyed out (the ones you muted don't).
  const seen = records.filter((row) => !row.mine && !row.muted && row.count > 0 && !fresh.includes(row));
  const me: Person | null = who
    ? {
        username: who.username,
        name: who.displayName || who.username,
        avatarUrl: who.avatarUrl || `/api/avatar/${encodeURIComponent(who.username)}`,
      }
    : null;
  const { shown, closing } = useFold<LineData>(me && (fresh.length || own || seen.length) ? { fresh, seen, own, me } : null);
  if (!shown) return null;
  return (
    <div class="chat-blinks-fold" data-closing={closing ? '' : undefined} aria-hidden={closing ? 'true' : undefined}>
      <div class="chat-blinks-fold-inner">
        <LineBody {...shown} refresh={refresh} />
      </div>
    </div>
  );
}

/**
 * The slim "new blinks" line above the chat list: shown only while someone
 * has blinks you haven't seen, or you have your own up (nothing without Blinks).
 */
export function BlinkLine() {
  return useBlinksOn() ? <Line /> : null;
}

/** The header's "Add a blink" button (nothing without Blinks). */
export function BlinkAddButton() {
  const on = useBlinksOn();
  const who = useMe()?.user;
  if (!on || !who) return null;
  return <IconButton icon="sparkles" label={t('chat.blinks.add')} variant="ghost" size="sm" onClick={() => void postBlink(who.username)} />;
}

// ── Avatars ──────────────────────────────────────────────────────────────

interface RingAvatarProps {
  readonly username: string;
  readonly person: Person;
  readonly size: number;
  readonly presence?: 'online' | 'offline';
}

function plain({ person, size, presence }: RingAvatarProps): ComponentChildren {
  return <Avatar person={person} size={size} label="" {...(presence ? { presence } : {})} />;
}

function RowRing(props: Readonly<RingAvatarProps>) {
  // Loaded by the line's query; a row never asks the server itself.
  const ring = useRow<BlinkRingRow>(BLINK_RINGS, props.username);
  const look = ringOf(ring);
  if (!look) return <>{plain(props)}</>;
  return (
    <Avatar
      person={props.person}
      size={props.size}
      label=""
      ring={look}
      pointerOnly
      actionLabel={t('chat.blinks.open', { name: props.person.name })}
      onClick={() => void openBlinks([props.username])}
      {...(props.presence ? { presence: props.presence } : {})}
    />
  );
}

/**
 * A chat-list row's avatar: with a ring when the person has blinks, and a
 * press on it opens them (the row itself stays the way in from the keyboard;
 * the line above, and the Blinks section, open them as buttons).
 */
export function RowAvatar(props: Readonly<RingAvatarProps>) {
  const on = useBlinksOn();
  return on && props.username ? <RowRing {...props} /> : <>{plain(props)}</>;
}

function HeaderRingOn({ username, person, presence }: Readonly<Omit<RingAvatarProps, 'size'>>) {
  const { record } = useRecord<BlinkRingRow>(BLINK_RINGS, username);
  const look = ringOf(record);
  if (!look) return null;
  return (
    <Avatar
      person={person}
      size={36}
      label=""
      ring={look}
      class="chat-thread-ring"
      actionLabel={t('chat.blinks.open', { name: person.name })}
      onClick={() => void openBlinks([username])}
      {...(presence ? { presence } : {})}
    />
  );
}

/** A direct chat's header: the person's ring as its own button, when they have blinks. */
export function HeaderRing(props: Readonly<Omit<RingAvatarProps, 'size'>>) {
  const on = useBlinksOn();
  return on && props.username ? <HeaderRingOn {...props} /> : null;
}

function HeaderFaceOn(props: Readonly<RingAvatarProps>) {
  const ring = useRow<BlinkRingRow>(BLINK_RINGS, props.username);
  return ringOf(ring) ? null : <>{plain(props)}</>;
}

/** The avatar inside the header's details button: left out while HeaderRing shows it. */
export function HeaderFace(props: Readonly<RingAvatarProps>) {
  const on = useBlinksOn();
  return on && props.username ? <HeaderFaceOn {...props} /> : <>{plain(props)}</>;
}
