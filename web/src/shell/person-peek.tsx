// The peeks of people, contacts and groups (the kinds in ./person-refs), and
// a person's large view. A person's peek is a hub (docs/references-plan.md,
// "More features" 7): picture, name, online now, email, Message and Call, then
// the lists and polls you share, recent mail between you and your next
// meeting together. What's quick shows at once; the rest has a skeleton:
//
//   the card          from the chip's own answer (name), at once
//   lists, polls,     GET /api/refs/hub/<username> (kept a minute, refreshed
//   meetings, online    on every open, so access is always checked again)
//   recent mail,      the browser's own JMAP (live queries), only when Mail
//   calendar events     and Calendar are yours
//
// A contact who isn't on Aird gets no notification when mentioned; their
// peek offers "Email them a link" to the page you're on. A group's peek says
// what kind it is, how many are in it, and (to its members) who.
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { RefPeekProps, RefViewProps, ResolvedRef } from '@contracts/refs';
import type { IconName } from '@contracts/ui';
import type { MenuItem } from '@kit/menu';
import type { PersonRef } from '@contracts/wire.generated';
import { actionContext, runActionById } from '@actions';
import { CAPABILITIES, getEngine, isEngineError, useQuery, type Where } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { cx } from '@kit/cx';
import { Icon } from '@kit/icons';
import { PersonCard } from '@kit/person';
import { closePeek, closeRefViewer, goneText, openedText } from '@kit/ref';
import { Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { callsEnabled, startCall } from '@lib/legacy/chat/calls';
import { chatSocket } from '@lib/legacy/chat/socket';
import { refsHttp, refsUser } from '@lib/refs/config';
import { formatInstant, fromISODate, toInstant } from '@lib/time';
import { contactEmails, contactName } from './people';
import { groupIcon, groupKindName, groupKindOf } from './person-refs';
import { me, navigate, usableSection } from './state';

type Args = Readonly<Record<string, unknown>>;

// ── The server's part of the hub ─────────────────────────────────────────

export interface HubPerson {
  readonly username: string;
  readonly name: string;
  readonly active: boolean;
  readonly email?: string;
  /** Only when you share a chat with them. */
  readonly online?: boolean;
}

/** End to end (the e2ee flag): the hub reads no sealed content; a sealed title comes as `sealedTitle` (title ""), opening in `space` / `field`. */
export interface HubSealed {
  readonly sealedTitle?: string;
  readonly space?: string;
  readonly field?: string;
}

/** A hub row's title: the sealed one opened on this device ('…' while it opens, '🔒' when it can't), else the plain one. */
export function hubTitle(item: Readonly<{ title: string }> & HubSealed): string {
  return item.sealedTitle ? openedText({ title: item.sealedTitle, space: item.space, field: item.field }) : item.title;
}

export interface HubList extends HubSealed {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  readonly done: number;
  readonly total: number;
}

export interface HubPoll extends HubSealed {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  readonly closed: boolean;
}

export interface HubMeeting extends HubSealed {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly state: string;
  readonly live: boolean;
}

export interface Hub {
  readonly person: HubPerson;
  readonly lists: readonly HubList[];
  readonly polls: readonly HubPoll[];
  readonly meetings: readonly HubMeeting[];
}

/** How long a hub answer is shown again at once (it's still asked for again on each open). */
export const HUB_TTL_MS = 60_000;
const hubs = new Map<string, { readonly at: number; readonly hub: Hub }>();

const arr = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

function cleanHub(raw: unknown, username: string): Hub {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Args;
  const person = (data.person && typeof data.person === 'object' ? data.person : {}) as Args;
  return {
    person: {
      username: typeof person.username === 'string' ? person.username : username,
      name: typeof person.name === 'string' ? person.name : username,
      active: person.active !== false,
      ...(typeof person.email === 'string' && person.email ? { email: person.email } : {}),
      ...(typeof person.online === 'boolean' ? { online: person.online } : {}),
    },
    lists: arr<HubList>(data.lists).filter((item) => typeof item?.url === 'string' && item.url.startsWith('/')),
    polls: arr<HubPoll>(data.polls).filter((item) => typeof item?.url === 'string' && item.url.startsWith('/')),
    meetings: arr<HubMeeting>(data.meetings).filter((item) => typeof item?.url === 'string' && item.url.startsWith('/')),
  };
}

function hubKey(username: string): string {
  return `${refsUser() ?? ''}\n${username.toLowerCase()}`;
}

/** GET /api/refs/hub/<username>. */
export async function loadHub(username: string, signal?: AbortSignal): Promise<Hub> {
  const raw = await refsHttp().get<unknown>(`/api/refs/hub/${encodeURIComponent(username)}`, signal ? { signal } : {});
  const hub = cleanHub(raw, username);
  hubs.set(hubKey(username), { at: Date.now(), hub });
  return hub;
}

/** The last answer, if it's recent enough to show while the new one loads. */
export function cachedHub(username: string, now = Date.now()): Hub | null {
  const found = hubs.get(hubKey(username));
  return found && now - found.at < HUB_TTL_MS ? found.hub : null;
}

/** Tests: forget the answers. */
export function forgetHubs(): void {
  hubs.clear();
}

/** A 404 from the engine's http (or anything else that says not_found). */
function notFound(error: unknown): boolean {
  if (isEngineError(error)) return error.code === 'not_found' || error.status === 404;
  return !!error && typeof error === 'object' && (error as { readonly code?: unknown }).code === 'not_found';
}

interface HubState {
  readonly hub: Hub | null;
  readonly failed: boolean;
  /** No hub for them: yourself, or an account gone since the chip was drawn. */
  readonly missing: boolean;
}

function useHub(username: string): HubState {
  const fresh = (): HubState & { key: string } => ({ key: username, hub: cachedHub(username), failed: false, missing: false });
  const [state, setState] = useState(fresh);
  useEffect(() => {
    const abort = new AbortController();
    setState((was) => (was.key === username ? was : fresh()));
    loadHub(username, abort.signal).then(
      (hub) => {
        if (!abort.signal.aborted) setState({ key: username, hub, failed: false, missing: false });
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        const missing = notFound(error);
        setState((was) => ({ key: username, hub: missing ? null : was.hub, failed: !missing, missing }));
      },
    );
    return () => abort.abort();
  }, [username]);
  return state.key === username ? state : fresh();
}

/** Online now: the hub's answer, then chat's live presence frames for them. */
function usePresence(username: string, initial: boolean | undefined): boolean | undefined {
  const [online, setOnline] = useState<boolean | undefined>(initial);
  useEffect(() => setOnline(initial), [initial, username]);
  useEffect(
    () =>
      chatSocket().subscribe((frame) => {
        if (frame.type === 'chat_presence' && frame['username'] === username) setOnline(frame['online'] === true);
      }),
    [username],
  );
  return online;
}

/** Whether a section is this person's (null until /api/me has said). */
function useSection(id: string): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    usableSection(id).then(
      (section) => {
        if (live) setOn(!!section);
      },
      () => {
        if (live) setOn(false);
      },
    );
    return () => {
      live = false;
    };
  }, [id]);
  return on;
}

/** The person's own JMAP account for a capability, once the session has loaded. */
function useAccount(capability: string): string | null {
  const session = getEngine().session.value;
  useEffect(() => {
    if (!session) void getEngine().jmapSession().catch(() => undefined);
  }, [session === null]);
  return session?.primaryAccounts[capability] ?? null;
}

// ── Rows ───────────────────────────────────────────────────────────────────

/** Leave the peek (and the large view) for a page in Aird. */
function openPage(url: string): void {
  closePeek();
  closeRefViewer();
  navigate(url);
}

function goTo(url: string) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openPage(url);
  };
}

interface RowProps {
  readonly href: string;
  readonly icon: IconName;
  readonly title: string;
  readonly sub?: string;
  readonly end?: ComponentChildren;
}

/** One thing you have together: a link with hover, press and focus feedback. */
function Row({ href, icon, title, sub, end }: RowProps) {
  return (
    <li>
      <a class="contacts-ref-row" href={href} onClick={goTo(href)}>
        <Icon name={icon} size={16} class="contacts-ref-row-icon" />
        <span class="contacts-ref-row-text">
          <span class="contacts-ref-row-title">{title}</span>
          {sub ? <span class="contacts-ref-row-sub">{sub}</span> : null}
        </span>
        {end ? <span class="contacts-ref-row-end">{end}</span> : null}
      </a>
    </li>
  );
}

function Block({ title, children, busy, empty, failed }: { readonly title: string; readonly children: ComponentChildren; readonly busy: boolean; readonly empty: boolean; readonly failed?: boolean }) {
  let body: ComponentChildren = children;
  if (busy && empty) body = <Skeleton lines={2} class="contacts-ref-skeleton" />;
  else if (failed && empty) body = <p class="contacts-ref-empty text-fg-error">{t('contacts.refs.hub.failed')}</p>;
  return (
    <section class="contacts-ref-block" aria-busy={busy ? true : undefined}>
      <h4 class="contacts-ref-heading">{title}</h4>
      {body}
    </section>
  );
}

const DAY_TIME: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' };

function SharedBlock({ hub, busy, failed, limit }: { readonly hub: Hub | null; readonly busy: boolean; readonly failed: boolean; readonly limit: number }) {
  const lists = hub?.lists ?? [];
  const polls = hub?.polls ?? [];
  const rows = [
    ...lists.map((item) => (
      <Row
        key={`l:${item.id}`}
        href={item.url}
        icon="list-checks"
        title={hubTitle(item) || t('contacts.refs.hub.untitled')}
        end={item.total > 0 ? t('contacts.refs.hub.progress', { done: Math.min(item.done, item.total), total: item.total }) : null}
      />
    )),
    ...polls.map((item) => (
      <Row key={`p:${item.id}`} href={item.url} icon="vote" title={hubTitle(item) || t('contacts.refs.hub.untitled')} end={item.closed ? t('contacts.refs.hub.closed') : null} />
    )),
  ].slice(0, limit);
  return (
    <Block title={t('contacts.refs.hub.shared')} busy={busy} empty={!rows.length} failed={failed}>
      {rows.length ? <ul class="contacts-ref-rows">{rows}</ul> : <p class="contacts-ref-empty">{t('contacts.refs.hub.noShared')}</p>}
    </Block>
  );
}

interface MailRow {
  readonly id: string;
  readonly subject?: string | null;
  readonly from?: readonly { readonly name?: string | null; readonly email?: string | null }[] | null;
  readonly receivedAt?: string;
}

function MailBlock({ account, email, limit }: { readonly account: string; readonly email: string; readonly limit: number }) {
  const where: Where = { source: 'jmap', account, type: 'Email' };
  const view = useQuery({
    ...where,
    filter: { operator: 'OR', conditions: [{ from: email }, { to: email }, { cc: email }] },
    sort: [{ property: 'receivedAt', isAscending: false }],
    properties: ['subject', 'from', 'receivedAt'],
    pageSize: limit,
  });
  const ids = view.ids.slice(0, limit).filter((id): id is string => typeof id === 'string');
  const engine = getEngine();
  const rows = ids.flatMap((id) => {
    const mail = engine.record<MailRow & Record<string, unknown>>(where, id).value;
    if (!mail) return [];
    const url = `/mail?account=${encodeURIComponent(account)}&email=${encodeURIComponent(id)}`;
    const sender = mail.from?.[0];
    const when = mail.receivedAt ? formatInstant(Date.parse(mail.receivedAt), { day: 'numeric', month: 'short' }) : '';
    return [<Row key={id} href={url} icon="mail" title={mail.subject?.trim() || t('contacts.refs.hub.noSubject')} sub={sender?.name || sender?.email || ''} end={when} />];
  });
  return (
    <Block title={t('contacts.refs.hub.mail')} busy={view.status === 'loading'} empty={!rows.length} failed={view.status === 'error'}>
      {rows.length ? <ul class="contacts-ref-rows">{rows}</ul> : <p class="contacts-ref-empty">{t('contacts.refs.hub.noMail')}</p>}
    </Block>
  );
}

interface EventRow {
  readonly id: string;
  readonly title?: string | null;
  readonly start?: string;
  readonly timeZone?: string | null;
  readonly showWithoutTime?: boolean;
}

/** When a calendar event starts, as an instant (its own zone; all-day events at midnight UTC). */
export function eventStart(event: Pick<EventRow, 'start' | 'timeZone' | 'showWithoutTime'>): number | null {
  const start = event.start ?? '';
  const date = fromISODate(start.slice(0, 10));
  if (!date) return null;
  if (event.showWithoutTime) return Date.UTC(date.year, date.month - 1, date.day);
  const [hour = 0, minute = 0] = start.slice(11, 16).split(':').map(Number);
  try {
    return toInstant(date, { hour, minute }, event.timeZone || 'UTC');
  } catch {
    return Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  }
}

interface Meeting {
  readonly key: string;
  readonly at: number;
  readonly live: boolean;
  readonly title: string;
  readonly url: string;
  readonly icon: IconName;
  /** An Aird meeting whose title is end to end. */
  readonly sealed?: boolean;
}

/** The calendar title of an end-to-end Aird meeting (aird/plugins/meet/e2ee.py). */
const AIRD_MEETING = 'Aird meeting';

/** Aird meetings first when one is running, then by time; a calendar copy of an Aird meeting shows once. */
export function mergeMeetings(aird: readonly HubMeeting[], events: readonly (EventRow & { readonly account: string })[], now = Date.now()): Meeting[] {
  const out: Meeting[] = aird.map((item) => {
    const at = Date.parse(item.startsAt.replace(/(\.\d{3})\d+/, '$1'));
    return { key: `m:${item.id}`, at: Number.isFinite(at) ? at : now, live: item.live, title: hubTitle(item), url: item.url, icon: 'video', sealed: !!item.sealedTitle };
  });
  for (const event of events) {
    const at = eventStart(event);
    if (at === null) continue;
    const title = event.title?.trim() ?? '';
    // An end-to-end meeting's calendar copy is titled "Aird meeting" (only the time goes to the calendar).
    const same = (item: Meeting) => item.title.trim() === title || (item.sealed === true && title === AIRD_MEETING);
    if (out.some((item) => same(item) && Math.abs(item.at - at) < 60_000)) continue;
    const url = `/calendar?account=${encodeURIComponent(event.account)}&event=${encodeURIComponent(event.id)}`;
    out.push({ key: `e:${event.account}:${event.id}`, at, live: false, title, url, icon: 'calendar' });
  }
  return out.sort((a, b) => Number(b.live) - Number(a.live) || a.at - b.at);
}

function MeetingRows({ meetings, limit }: { readonly meetings: readonly Meeting[]; readonly limit: number }) {
  return (
    <ul class="contacts-ref-rows">
      {meetings.slice(0, limit).map((item) => (
        <Row
          key={item.key}
          href={item.url}
          icon={item.icon}
          title={item.title || t('contacts.refs.hub.untitled')}
          end={
            item.live ? (
              <span class="contacts-ref-live">
                <span class="kit-ref-live-dot" aria-hidden="true" />
                {t('core.refs.live.now')}
              </span>
            ) : (
              formatInstant(item.at, DAY_TIME)
            )
          }
        />
      ))}
    </ul>
  );
}

interface MeetingsProps {
  readonly hub: Hub | null;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly limit: number;
}

function MeetingsWithCalendar({ hub, busy, failed, limit, account, email }: MeetingsProps & { readonly account: string; readonly email: string }) {
  const where: Where = { source: 'jmap', account, type: 'CalendarEvent' };
  // From the start of this hour, so the query stays the same while it's open.
  const after = useMemo(() => new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().replace('.000Z', 'Z'), []);
  const view = useQuery({
    ...where,
    filter: { operator: 'AND', conditions: [{ participant: email }, { after }] },
    sort: [{ property: 'start', isAscending: true }],
    properties: ['title', 'start', 'duration', 'timeZone', 'showWithoutTime'],
    pageSize: limit,
  });
  const engine = getEngine();
  const events = view.ids
    .slice(0, limit)
    .filter((id): id is string => typeof id === 'string')
    .flatMap((id) => {
      const event = engine.record<EventRow & Record<string, unknown>>(where, id).value;
      return event ? [{ ...event, id, account }] : [];
    });
  const meetings = mergeMeetings(hub?.meetings ?? [], events);
  const waiting = (busy && !hub) || (view.status === 'loading' && !meetings.length);
  return (
    <Block title={t(limit === 1 ? 'contacts.refs.hub.nextMeeting' : 'contacts.refs.hub.meetings')} busy={waiting} empty={!meetings.length} failed={failed && view.status === 'error'}>
      {meetings.length ? <MeetingRows meetings={meetings} limit={limit} /> : <p class="contacts-ref-empty">{t('contacts.refs.hub.noMeeting')}</p>}
    </Block>
  );
}

function MeetingsBlock(props: MeetingsProps & { readonly account: string | null; readonly email: string }) {
  if (props.account && props.email) return <MeetingsWithCalendar {...props} account={props.account} email={props.email} />;
  const meetings = mergeMeetings(props.hub?.meetings ?? [], []);
  return (
    <Block title={t(props.limit === 1 ? 'contacts.refs.hub.nextMeeting' : 'contacts.refs.hub.meetings')} busy={props.busy} empty={!meetings.length} failed={props.failed}>
      {meetings.length ? <MeetingRows meetings={meetings} limit={props.limit} /> : <p class="contacts-ref-empty">{t('contacts.refs.hub.noMeeting')}</p>}
    </Block>
  );
}

// ── Message and Call ─────────────────────────────────────────────────────

/** Open (or start) the direct chat with them. */
export async function messagePerson(username: string, title: string): Promise<void> {
  const ran = await runActionById('chat.message-person', { ...actionContext.value, selection: [{ kind: 'person', id: username, title }] });
  if (!ran) throw new Error('chat');
  closePeek();
  closeRefViewer();
}

/** Ring them: their direct chat's call (made first if there's none yet). */
export async function callPerson(username: string): Promise<void> {
  const reply = await getEngine().http.post<{ conversation?: { id?: unknown } }>('/api/chat/conversations', { username });
  const id = typeof reply.conversation?.id === 'string' ? reply.conversation.id : '';
  if (!id) throw new Error('chat');
  startCall(id, 'audio');
  closePeek();
  closeRefViewer();
}

function failed(message: string) {
  return (error: unknown) => {
    toast({ message, tone: 'error' });
    throw error;
  };
}

// ── A person ─────────────────────────────────────────────────────────────

/** Message and Call (Call only where calls are on); none for yourself. */
function personActions(username: string, name: string): MenuItem[] {
  if (username.toLowerCase() === (refsUser() ?? '').toLowerCase()) return [];
  const actions: MenuItem[] = [{ id: 'message', label: t('contacts.refs.message'), icon: 'message', run: () => messagePerson(username, name).catch(failed(t('contacts.refs.messageFailed'))) }];
  if (callsEnabled()) actions.push({ id: 'call', label: t('contacts.refs.call'), icon: 'phone', run: () => callPerson(username).catch(failed(t('contacts.refs.callFailed'))) });
  return actions;
}

function presenceOf(online: boolean | undefined): 'online' | 'offline' | undefined {
  if (online === undefined) return undefined;
  return online ? 'online' : 'offline';
}

function PersonHub({ item, compact }: { readonly item: ResolvedRef; readonly compact: boolean }) {
  const username = item.entity?.id ?? item.name;
  const { hub, failed: hubFailed, missing } = useHub(username);
  const online = usePresence(username, hub?.person.online);
  const chatOn = useSection('chat');
  const mailOn = useSection('mail');
  const calendarOn = useSection('calendar');
  const mailAccount = useAccount(CAPABILITIES.mail);
  const calendarAccount = useAccount(CAPABILITIES.calendars);
  const name = hub?.person.name || item.title || username;
  const email = hub?.person.email ?? '';
  const person: PersonRef = { username, name, avatarUrl: `/api/avatar/${encodeURIComponent(username)}`, ...(email ? { email } : {}) };
  const actions = chatOn ? personActions(username, name) : [];
  const limit = compact ? 3 : 5;
  const busy = !hub && !hubFailed && !missing;
  const presence = presenceOf(online);
  if (hub?.person.active === false) {
    // Removed since the chip was drawn: greyed, and nothing to do with them.
    return (
      <div class="contacts-ref-person">
        <PersonCard person={{ username, name }} status={goneText('person', name)} muted />
      </div>
    );
  }
  return (
    <div class={cx('contacts-ref-person', !compact && 'contacts-ref-person-large')}>
      <PersonCard
        person={person}
        presence={presence}
        presenceText={online ? t('contacts.refs.onlineNow') : undefined}
        status={`@${username}`}
        actions={actions}
        actionsFirst
      >
        {missing ? null : (
          <div class="contacts-ref-hub">
            <SharedBlock hub={hub} busy={busy} failed={hubFailed} limit={limit} />
            {mailOn && mailAccount && email ? <MailBlock account={mailAccount} email={email} limit={limit} /> : null}
            <MeetingsBlock hub={hub} busy={busy} failed={hubFailed} limit={compact ? 1 : 3} account={calendarOn ? calendarAccount : null} email={email} />
          </div>
        )}
      </PersonCard>
    </div>
  );
}

export function PersonPeek({ item, compact = true }: RefPeekProps) {
  return <PersonHub item={item} compact={compact} />;
}

export function PersonView({ item }: RefViewProps) {
  return <PersonHub item={item} compact={false} />;
}

// ── A contact ────────────────────────────────────────────────────────────

interface ContactCard {
  readonly name: string;
  readonly emails: readonly string[];
  readonly phone: string;
  readonly organization: string;
  readonly photo: string | null;
}

async function contactPhoto(account: string, card: Args): Promise<string | null> {
  const media = card.media && typeof card.media === 'object' ? Object.values(card.media as Args) : [];
  const photo = media.find((entry): entry is Args => !!entry && typeof entry === 'object' && ((entry as Args).kind ?? 'photo') === 'photo');
  if (!photo) return null;
  if (typeof photo.blobId !== 'string') return typeof photo.uri === 'string' && /^(https:|data:image\/)/.test(photo.uri) ? photo.uri : null;
  const type = typeof photo.mediaType === 'string' ? photo.mediaType : 'image/jpeg';
  const blob = await getEngine().download(account, photo.blobId, 'photo', type);
  return URL.createObjectURL(new Blob([blob], { type }));
}

/** The card, from the person's own address book (JMAP ContactCard/get). Null when it's gone. */
export async function loadContact(account: string, id: string): Promise<ContactCard | null> {
  const [answer] = await getEngine().jmap([['ContactCard/get', { accountId: account, ids: [id], properties: ['id', 'name', 'emails', 'phones', 'organizations', 'media'] }]]);
  const card = arr<Args>(answer?.list).find((entry) => entry?.id === id);
  if (!card) return null;
  const phones = card.phones && typeof card.phones === 'object' ? Object.values(card.phones as Args) : [];
  const phone = phones.map((entry) => (entry && typeof entry === 'object' ? (entry as Args).number : null)).find((value): value is string => typeof value === 'string' && value.trim() !== '');
  const orgs = card.organizations && typeof card.organizations === 'object' ? Object.values(card.organizations as Args) : [];
  const organization = orgs.map((entry) => (entry && typeof entry === 'object' ? (entry as Args).name : null)).find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return { name: contactName(card), emails: contactEmails(card), phone: phone ?? '', organization: organization ?? '', photo: await contactPhoto(account, card).catch(() => null) };
}

/** The mailto: for "Email them a link": the page you're on, from you. */
export function linkMail(address: string, from: string, url: string): string {
  const params = new URLSearchParams();
  params.set('subject', t('contacts.refs.emailLinkSubject', { name: from }));
  params.set('body', t('contacts.refs.emailLinkBody', { name: from, url }));
  // URLSearchParams writes spaces as "+", which mailto: (RFC 6068) reads as a plus sign.
  return `mailto:${encodeURIComponent(address).replace(/%40/g, '@')}?${params.toString().replace(/\+/g, '%20')}`;
}

/** Open the composer on it (Mail's, when Mail is yours; the device's mail app otherwise). */
export async function emailLink(address: string): Promise<void> {
  const who = me.value?.user;
  const from = who?.displayName || who?.username || refsUser() || '';
  const mailto = linkMail(address, from, globalThis.location.href);
  closePeek();
  closeRefViewer();
  if (await usableSection('mail')) navigate(`/mail?compose=${encodeURIComponent(mailto)}`);
  else globalThis.location.assign(mailto);
}

export function ContactPeek({ item }: RefPeekProps) {
  const account = item.entity?.accountId ?? '';
  const id = item.entity?.id ?? '';
  const [state, setState] = useState<{ key: string; card: ContactCard | null; failed: boolean; done: boolean }>({ key: '', card: null, failed: false, done: false });
  const key = `${account}/${id}`;
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    if (!account || !id) {
      setState({ key, card: null, failed: false, done: true });
      return undefined;
    }
    loadContact(account, id).then(
      (card) => {
        url = card?.photo?.startsWith('blob:') ? card.photo : null;
        if (live) setState({ key, card, failed: false, done: true });
      },
      () => {
        if (live) setState({ key, card: null, failed: true, done: true });
      },
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [key]);
  const card = state.key === key ? state.card : null;
  const done = state.key === key && state.done;
  const name = card?.name || item.title;
  const email = card?.emails[0] ?? '';
  const person: PersonRef = { name, ...(email ? { email } : {}), ...(card?.photo ? { avatarUrl: card.photo } : {}) };
  const actions: MenuItem[] = email ? [{ id: 'link', label: t('contacts.refs.emailLink'), icon: 'send', run: () => emailLink(email) }] : [];
  return (
    <div class="contacts-ref-person">
      <PersonCard person={person} status={card?.organization || undefined} actions={actions} actionsFirst>
        {done ? null : <Skeleton lines={2} class="contacts-ref-skeleton" />}
        {state.failed ? <p class="contacts-ref-empty text-fg-error">{t('contacts.refs.hub.failed')}</p> : null}
        {done && !card && !state.failed ? <p class="contacts-ref-empty">{t('core.refs.gone.contact')}</p> : null}
        {card?.emails.length && card.emails.length > 1 ? (
          <ul class="contacts-ref-rows">
            {card.emails.slice(1, 3).map((address) => (
              <li key={address} class="contacts-ref-fact">
                <Icon name="mail" size={14} />
                <span class="truncate">{address}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {card?.phone ? (
          <p class="contacts-ref-fact">
            <Icon name="phone" size={14} />
            <span class="truncate">{card.phone}</span>
          </p>
        ) : null}
        <p class="contacts-ref-note">
          <Icon name="info" size={14} />
          <span>{t('contacts.refs.notOnAird')}</span>
        </p>
      </PersonCard>
    </div>
  );
}

// ── A group ──────────────────────────────────────────────────────────────

export interface GroupInfo {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly members: number;
  readonly state: 'ok' | 'paused' | 'gone';
  readonly people?: readonly string[];
}

/** GET /api/next/tags/groups/<gid>: who is in it (names only for its members). */
export async function loadGroup(id: string, signal?: AbortSignal): Promise<GroupInfo> {
  if (!/^(?:chat|tag|org):[A-Za-z0-9_.:-]{1,80}$/.test(id)) throw new Error('group');
  const raw = await getEngine().http.get<Args>(`/api/next/tags/groups/${id}`, signal ? { signal } : {});
  const state = raw.state === 'paused' || raw.state === 'gone' ? raw.state : 'ok';
  return {
    id: typeof raw.id === 'string' ? raw.id : id,
    kind: typeof raw.kind === 'string' ? raw.kind : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    members: typeof raw.members === 'number' ? raw.members : 0,
    state,
    ...(Array.isArray(raw.people) ? { people: (raw.people as unknown[]).filter((name): name is string => typeof name === 'string' && name !== '') } : {}),
  };
}

const MAX_NAMES = 12;

function useGroup(id: string): { readonly info: GroupInfo | null; readonly failed: boolean } {
  const [state, setState] = useState<{ id: string; info: GroupInfo | null; failed: boolean }>({ id: '', info: null, failed: false });
  useEffect(() => {
    if (!id) return undefined;
    const abort = new AbortController();
    loadGroup(id, abort.signal).then(
      (info) => {
        if (!abort.signal.aborted) setState({ id, info, failed: false });
      },
      () => {
        if (!abort.signal.aborted) setState({ id, info: null, failed: true });
      },
    );
    return () => abort.abort();
  }, [id]);
  return state.id === id ? state : { info: null, failed: false };
}

function GroupNames({ names, limit }: { readonly names: readonly string[]; readonly limit: number }) {
  const shown = names.slice(0, limit);
  if (!shown.length) return null;
  return (
    <ul class="contacts-ref-names" aria-label={t('contacts.refs.group.who')}>
      {shown.map((name) => (
        <li key={name} class="contacts-ref-name">
          <Avatar person={{ username: name, avatarUrl: `/api/avatar/${encodeURIComponent(name)}` }} size={20} label="" />
          <span class="truncate">{name}</span>
        </li>
      ))}
      {names.length > shown.length ? <li class="contacts-ref-more">{t('contacts.refs.group.more', { count: names.length - shown.length })}</li> : null}
    </ul>
  );
}

function GroupState({ info, failed }: { readonly info: GroupInfo | null; readonly failed: boolean }) {
  if (failed) return <p class="contacts-ref-empty text-fg-error">{t('contacts.refs.hub.failed')}</p>;
  if (!info) return <Skeleton lines={2} avatar class="contacts-ref-skeleton" />;
  if (info.state === 'paused') return <p class="contacts-ref-note">{t('contacts.refs.group.paused')}</p>;
  if (info.state === 'gone') return <p class="contacts-ref-note">{t('core.refs.gone.group')}</p>;
  return info.people ? null : <p class="contacts-ref-empty">{t('contacts.refs.group.namesHidden')}</p>;
}

export function GroupPeek({ item, compact = true }: RefPeekProps) {
  const id = item.entity?.id ?? '';
  const { info, failed: failedToLoad } = useGroup(id);
  const liveCount = typeof item.live?.members === 'number' ? item.live.members : 0;
  const chat = groupKindOf(id) === 'chat';
  return (
    <div class="contacts-ref-group" data-state={info?.state ?? 'ok'}>
      <p class="contacts-ref-group-kind">
        <Icon name={groupIcon(id)} size={14} />
        <span>{groupKindName(id)}</span>
        <span aria-hidden="true">·</span>
        <span>{t('contacts.refs.group.members', { count: info?.members ?? liveCount })}</span>
      </p>
      <GroupState info={info} failed={failedToLoad} />
      {info?.people ? <GroupNames names={info.people} limit={compact ? MAX_NAMES : 200} /> : null}
      {chat && info?.state !== 'gone' ? (
        <Button size="sm" variant="soft" icon="message" onClick={() => openPage(`/chat?c=${encodeURIComponent(id.slice(id.indexOf(':') + 1))}`)}>
          {t('contacts.refs.group.openChat')}
        </Button>
      ) : null}
    </div>
  );
}
