// The reading pane: one conversation (or message), oldest first. Unread
// messages, the newest and the one opened start expanded; older read ones
// fold to a line, and a long middle folds to "N more". Each message has its
// sender details, banners (junk, forged sender, images, unsubscribe), body,
// attachments and its own reply buttons.
import type { Ref } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getEngine, useRecord } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { ErrorState, Skeleton, EmptyState } from '@kit/states';
import { Tooltip } from '@kit/tooltip';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { colorFor, toneClass } from '@kit/tokens';
import { useBreakpoint } from '@kit/layout';
import { getAction, runAction, actionContext } from '@actions';
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { MailUnsubscribe } from '@contracts/wire.generated';
import { t, getSetting } from '@shell';
import { DETAIL_PROPS } from '../data/props';
import { has, KEYWORD, SYSTEM_KEYWORDS, whereOf, type Email, type EmailAddress, type Thread } from '../data/types';
import type { MailboxSet } from '../data/mailboxes';
import { mailboxName } from '../data/mailboxes';
import { applyUpdates } from '../data/mutate';
import { useWatch } from '../data/watch';
import { go, type MailRoute } from '../state/route';
import { mailView, refsFor, rowKey } from '../state/context';
import { composeValue, type ComposeMode } from '../state/compose-route';
import { actPrefs, tagRefs } from '../state/prefs';
import { addressLabel, fullTime, shortTime } from '../list/MailRow';
import { MessageBody } from './MessageBody';
import { Attachments } from './Attachments';
import { visibleAttachments } from './attachments-data';
import { importance, listInfo, listName, looksForged, receiptTo, authResults } from './headers';
import { showImagesFor } from './images';
import { printMessage, readAloud, stopReading } from './tools';
import { setFrameDoc } from './docs';

export interface ReaderProps {
  readonly route: MailRoute;
  readonly account: string;
  readonly emailId: string;
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly me: ReadonlySet<string>;
  readonly onClose: () => void;
}

const MARK_DELAY: Readonly<Record<string, number | null>> = { instant: 0, delay3: 3000, delay5: 5000, never: null };

function people(list: readonly EmailAddress[] | null | undefined, me: ReadonlySet<string>): string {
  return (list ?? []).map((address) => (me.has(address.email.toLowerCase()) ? t('mail.list.me') : addressLabel(address))).join(', ');
}

function compose(route: MailRoute, mode: ComposeMode, account: string, emailId: string): void {
  go(route, { compose: composeValue({ mode, account, emailId }) });
}

/** When it was sent (by the sender's clock), else when it arrived. */
function dateLine(email: Email): string {
  const when = email.sentAt ?? email.receivedAt;
  return when ? fullTime(Date.parse(when)) : '';
}

function DetailsTable({ email, me }: Readonly<{ email: Email; me: ReadonlySet<string> }>) {
  const auth = authResults(email);
  const rows: [string, string][] = [
    [t('mail.details.from'), (email.from ?? []).map((a) => `${addressLabel(a)} <${a.email}>`).join(', ')],
    [t('mail.details.replyTo'), (email.replyTo ?? []).map((a) => a.email).join(', ')],
    [t('mail.details.to'), people(email.to, me)],
    [t('mail.details.cc'), people(email.cc, me)],
    [t('mail.details.bcc'), people(email.bcc, me)],
    [t('mail.details.date'), dateLine(email)],
    [t('mail.details.subject'), email.subject ?? ''],
    [t('mail.details.security'), [auth.spf && `SPF ${auth.spf}`, auth.dkim && `DKIM ${auth.dkim}`, auth.dmarc && `DMARC ${auth.dmarc}`].filter(Boolean).join(' · ')],
  ];
  return (
    <dl class="mail-details">
      {rows
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <div key={label} class="mail-details-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
    </dl>
  );
}

async function unsubscribe(account: string, email: Email): Promise<void> {
  const answer = await getEngine().http.post<MailUnsubscribe>('/api/mail/unsubscribe', { accountId: account, emailId: email.id });
  if (answer.done) {
    toast({ message: t('mail.unsubscribe.done'), tone: 'success' });
    return;
  }
  if (answer.mailto) {
    const view = mailView.peek();
    if (view) go(view.route, { compose: composeValue({ mode: 'mailto', account: null, emailId: null, mailto: answer.mailto }) });
    return;
  }
  if (answer.url) {
    globalThis.open(answer.url, '_blank', 'noopener,noreferrer');
    toast({ message: t('mail.unsubscribe.manual'), tone: 'info' });
    return;
  }
  toast({ message: t('mail.unsubscribe.failed', { reason: answer.reason }), tone: 'error' });
}

interface CardProps {
  readonly route: MailRoute;
  readonly account: string;
  readonly email: Email;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly me: ReadonlySet<string>;
  readonly set: MailboxSet | undefined;
  readonly focus: boolean;
}

type RunAction = (id: string) => void;

interface MenuState {
  readonly plain: boolean;
  readonly setPlain: (on: boolean) => void;
  readonly frameDoc: { readonly current: Document | null };
}

/** The message's own menu: the ways to reply, how to view it, and the rarer actions. */
function cardMenu(route: MailRoute, account: string, email: Email, view: MenuState, run: RunAction): MenuEntry[] {
  const from = email.from?.[0];
  const reply = (mode: ComposeMode) => () => compose(route, mode, account, email.id);
  return [
    { id: 'reply', label: t('mail.action.reply'), icon: 'reply', run: reply('reply') },
    { id: 'replyAll', label: t('mail.action.replyAll'), icon: 'reply-all', run: reply('replyAll') },
    { id: 'forward', label: t('mail.action.forward'), icon: 'forward', run: reply('forward') },
    { id: 'redirect', label: t('mail.action.redirect'), icon: 'corner-up-right', run: reply('redirect') },
    { id: 'editAsNew', label: t('mail.action.editAsNew'), icon: 'copy', run: reply('editAsNew') },
    { kind: 'separator' },
    {
      id: 'unread',
      label: t('mail.action.markUnreadFromHere'),
      icon: 'mail',
      run: () => {
        const done = applyUpdates(account, new Map([[email.id, { [`keywords/${KEYWORD.seen}`]: null }]]), t('mail.action.markUnread'));
        toast({ message: t('mail.done.markedUnread', { count: 1 }), tone: 'success', undo: done.undo });
      },
    },
    { id: 'plain', label: view.plain ? t('mail.reader.showFormatted') : t('mail.reader.showPlain'), icon: 'type', run: () => view.setPlain(!view.plain) },
    { id: 'print', label: t('mail.action.print'), icon: 'printer', run: () => printMessage(account, email, view.frameDoc.current) },
    { id: 'aloud', label: t('mail.action.readAloud'), icon: 'volume-2', run: () => readAloud(view.frameDoc.current, email) },
    { id: 'translate', label: t('mail.action.translate'), icon: 'languages', run: () => run('mail.translate') },
    { id: 'original', label: t('mail.action.showOriginal'), icon: 'file-code', run: () => run('mail.showOriginal') },
    { id: 'eml', label: t('mail.action.download'), icon: 'download', run: () => run('mail.download') },
    { kind: 'separator' },
    { id: 'filter', label: t('mail.action.filterLike'), icon: 'filter', run: () => run('mail.filterLike') },
    { id: 'block', label: t('mail.action.blockSender', { sender: addressLabel(from) }), icon: 'ban', danger: true, run: () => run('mail.blockSender') },
    { id: 'delete', label: t('mail.action.deleteMessage'), icon: 'trash', danger: true, run: () => run('mail.deleteMessage') },
  ];
}

const receivedAt = (email: Email) => (email.receivedAt ? Date.parse(email.receivedAt) : null);

interface FoldedProps {
  readonly email: Email;
  readonly me: ReadonlySet<string>;
  readonly cardRef: Ref<HTMLElement>;
  readonly onToggle: () => void;
}

/** An older read message, folded to one line: who, a preview and when. */
function FoldedCard({ email, me, cardRef, onToggle }: FoldedProps) {
  const from = email.from?.[0];
  const at = receivedAt(email);
  const fromMe = me.has((from?.email ?? '').toLowerCase());
  return (
    <article ref={cardRef} class="mail-card mail-card-folded" aria-label={t('mail.reader.messageFrom', { name: addressLabel(from) })}>
      <button type="button" class="mail-card-fold-btn" aria-expanded="false" onClick={onToggle}>
        <Avatar person={{ name: addressLabel(from), email: from?.email }} size={28} />
        <span class={cx('mail-card-who', !has(email.keywords, KEYWORD.seen) && 'font-semibold')}>{fromMe ? t('mail.list.me') : addressLabel(from)}</span>
        {has(email.keywords, KEYWORD.draft) ? <span class="mail-draft">{t('mail.state.draft')}</span> : null}
        <span class="mail-card-preview">{email.preview}</span>
        {email.hasAttachment ? <Icon name="paperclip" size={14} label={t('mail.state.attachment')} /> : null}
        {at ? <time dateTime={email.receivedAt}>{shortTime(at, Date.now())}</time> : null}
      </button>
    </article>
  );
}

interface WhoProps {
  readonly account: string;
  readonly email: Email;
  readonly me: ReadonlySet<string>;
  readonly details: boolean;
  readonly onDetails: () => void;
}

/** Sender, their address, Unsubscribe, who else it went to (opens the details) and the mailing list. */
function CardWho({ account, email, me, details, onDetails }: WhoProps) {
  const from = email.from?.[0];
  const name = addressLabel(from);
  const list = listInfo(email);
  const listLabel = list ? listName(list) : null;
  const leave = () => void unsubscribe(account, email).catch(() => toast({ message: t('mail.unsubscribe.error'), tone: 'error' }));
  return (
    <div class="mail-card-who-block">
      <div class="mail-card-line">
        <span class="mail-card-name">{name || t('mail.list.unknownSender')}</span>
        {from?.email && from.email !== name ? <span class="mail-card-address">&lt;{from.email}&gt;</span> : null}
        {list ? (
          <button type="button" class="mail-unsub" onClick={leave}>
            {t('mail.unsubscribe.button')}
          </button>
        ) : null}
      </div>
      <button type="button" class="mail-card-to" aria-expanded={details} onClick={onDetails}>
        {t('mail.reader.toWho', { names: people([...(email.to ?? []), ...(email.cc ?? [])], me) || t('mail.list.noRecipients') })}
        <Icon name={details ? 'chevron-up' : 'chevron-down'} size={14} />
      </button>
      {listLabel ? <span class="mail-card-list">{t('mail.reader.viaList', { list: listLabel })}</span> : null}
    </div>
  );
}

interface ToolsProps {
  readonly route: MailRoute;
  readonly account: string;
  readonly email: Email;
  readonly menu: MenuEntry[];
  readonly run: RunAction;
}

/** Priority, time, star, reply (or Edit for a draft) and the message menu. */
function CardTools({ route, account, email, menu, run }: ToolsProps) {
  const at = receivedAt(email);
  const starred = has(email.keywords, KEYWORD.flagged);
  return (
    <div class="mail-card-tools">
      {importance(email) === 'high' ? <Icon name="alert-circle" size={16} label={t('mail.state.highPriority')} class="text-warning" /> : null}
      {at ? (
        <Tooltip label={fullTime(at)}>
          <time class="mail-card-time" dateTime={email.receivedAt}>
            {shortTime(at, Date.now())}
          </time>
        </Tooltip>
      ) : null}
      <IconButton icon="star" label={starred ? t('mail.action.unstar') : t('mail.action.star')} pressed={starred} class={cx(starred && 'mail-star-on')} onClick={() => run('mail.toggleStar')} />
      {has(email.keywords, KEYWORD.draft) ? (
        <Button size="sm" variant="soft" icon="pencil" onClick={() => compose(route, 'draft', account, email.id)}>
          {t('mail.reader.editDraft')}
        </Button>
      ) : (
        <IconButton icon="reply" label={t('mail.action.reply')} onClick={() => compose(route, 'reply', account, email.id)} />
      )}
      <MenuButton icon="more-vertical" label={t('mail.reader.messageMenu')} entries={menu} />
    </div>
  );
}

/** The message's own tags (not the system ones such as read or starred). */
function CardTags({ email }: Readonly<{ email: Email }>) {
  const tags = tagRefs();
  const keywords = Object.keys(email.keywords ?? {}).filter((keyword) => email.keywords?.[keyword] && !SYSTEM_KEYWORDS.has(keyword.toLowerCase()));
  if (!keywords.length) return null;
  return (
    <div class="mail-card-tags">
      {keywords.map((keyword) => {
        const tag = tags.get(keyword);
        return (
          <span key={keyword} class={cx('mail-tag', toneClass(tag?.color ?? colorFor(keyword)))}>
            {tag?.name ?? keyword.replace(/^\$/, '')}
          </span>
        );
      })}
    </div>
  );
}

/** The person asking for a read receipt, while it hasn't been answered and receipts aren't turned off. */
function receiptAsker(email: Email): string | null {
  const receipt = receiptTo(email);
  if (!receipt || has(email.keywords, KEYWORD.mdnSent) || getSetting<string>('mail.receipts') === 'never') return null;
  return addressLabel(receipt);
}

/** Junk, a forged sender, a read-receipt request. */
function CardBanners({ account, email, junk, run }: Readonly<{ account: string; email: Email; junk: boolean; run: RunAction }>) {
  const asker = receiptAsker(email);
  const ignoreReceipt = () => applyUpdates(account, new Map([[email.id, { [`keywords/${KEYWORD.mdnSent}`]: true }]]), t('mail.banner.receiptIgnored'));
  return (
    <>
      {junk ? (
        <div class="mail-banner mail-banner-warning" role="status">
          <Icon name="shield-alert" size={16} />
          <span class="mail-banner-text">{t('mail.banner.junk')}</span>
          <Button size="xs" variant="soft" onClick={() => run('mail.notSpam')}>
            {t('mail.action.notSpam')}
          </Button>
        </div>
      ) : null}
      {looksForged(email) ? (
        <div class="mail-banner mail-banner-error" role="alert">
          <Icon name="triangle-alert" size={16} />
          <span class="mail-banner-text">{t('mail.banner.forged', { address: email.from?.[0]?.email ?? '' })}</span>
        </div>
      ) : null}
      {asker ? (
        <div class="mail-banner mail-banner-info" role="status">
          <Icon name="mail-check" size={16} />
          <span class="mail-banner-text">{t('mail.banner.receipt', { name: asker })}</span>
          <Button size="xs" variant="ghost" onClick={ignoreReceipt}>
            {t('mail.banner.receiptIgnore')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function MessageCard({ route, account, email, expanded, onToggle, me, set, focus }: Readonly<CardProps>) {
  const [details, setDetails] = useState(false);
  const [images, setImages] = useState(false);
  const [plain, setPlain] = useState(() => getSetting<boolean>('mail.plain_view') === true);
  const [hover, setHover] = useState<string | null>(null);
  const frameDoc = useRef<Document | null>(null);
  const card = useRef<HTMLElement>(null);
  const from = email.from?.[0];
  const junkBox = set?.byRole.get('junk')?.id;
  const junk = has(email.keywords, KEYWORD.junk) || (!!junkBox && has(email.mailboxIds, junkBox));
  const showImages = images || showImagesFor(from?.email, junk);
  const inlineCids = useMemo(() => new Set<string>(), [email.id]);
  const attachments = visibleAttachments(email.attachments, inlineCids);

  useEffect(() => {
    if (focus) card.current?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  const run = (id: string) => {
    const def = getAction(id);
    if (def) void runAction(def, { ...actionContext.value, selection: [{ kind: 'mail.email', id: email.id, accountId: account }] });
  };

  if (!expanded) return <FoldedCard email={email} me={me} cardRef={card} onToggle={onToggle} />;

  const name = addressLabel(from);
  return (
    <article ref={card} class={cx('mail-card', junk && 'mail-card-junk')} aria-label={t('mail.reader.messageFrom', { name })}>
      <header class="mail-card-head">
        <button type="button" class="mail-card-avatar" onClick={onToggle} aria-expanded="true" aria-label={t('mail.reader.collapse')}>
          <Avatar person={{ name, email: from?.email }} size={36} />
        </button>
        <CardWho account={account} email={email} me={me} details={details} onDetails={() => setDetails(!details)} />
        <CardTools route={route} account={account} email={email} menu={cardMenu(route, account, email, { plain, setPlain, frameDoc }, run)} run={run} />
      </header>
      {details ? <DetailsTable email={email} me={me} /> : null}
      <CardTags email={email} />
      <CardBanners account={account} email={email} junk={junk} run={run} />
      <MessageBody
        account={account}
        emailId={email.id}
        sender={from?.email}
        title={t('mail.reader.messageFrom', { name })}
        junk={junk}
        showImages={showImages}
        onShowImages={() => setImages(true)}
        plain={plain}
        onHover={setHover}
        onDocument={(doc) => {
          frameDoc.current = doc;
          setFrameDoc(rowKey(account, email.id), doc);
        }}
      />
      <Attachments account={account} parts={attachments} subject={email.subject ?? ''} />
      {hover ? (
        <div class="mail-link-status" aria-hidden="true">
          {hover}
        </div>
      ) : null}
    </article>
  );
}

/** Deleted: in Trash and nowhere else. */
const onlyIn = (email: Email, box: string | undefined) => !!box && has(email.mailboxIds, box) && Object.keys(email.mailboxIds ?? {}).length === 1;

/** Messages that start open: the one asked for, unread ones and drafts, and the newest. */
function startOpen(members: readonly Email[], emailId: string): Set<string> {
  const open = new Set<string>([emailId]);
  for (const item of members) if (!has(item.keywords, KEYWORD.seen) || has(item.keywords, KEYWORD.draft)) open.add(item.id);
  const last = members.at(-1);
  if (last) open.add(last.id);
  return open;
}

/** A long run of read messages in the middle, folded into "N more" (empty when nothing folds). */
function foldedMiddle(members: readonly Email[], expanded: ReadonlySet<string>, middleOpen: boolean): Email[] {
  if (members.length <= 4 || middleOpen) return [];
  const firstOpen = members.findIndex((item) => expanded.has(item.id));
  const end = firstOpen > 1 ? firstOpen : members.length - 1;
  return members.slice(1, Math.max(1, end)).filter((item) => !expanded.has(item.id));
}

const TOOLBAR_IDS = ['mail.archive', 'mail.delete', 'mail.spam', 'mail.move', 'mail.tag', 'mail.snooze', 'mail.toggleRead'];

/** The toolbar's actions that apply to this message. */
function toolbarFor(ctx: ActionContext): ActionDef[] {
  return TOOLBAR_IDS.flatMap((id) => {
    const def = getAction(id);
    try {
      return def?.when(ctx) ? [def] : [];
    } catch {
      return [];
    }
  });
}

/** The folders it's in, apart from Inbox. */
function folderNames(email: Email, set: MailboxSet | undefined): string[] {
  return Object.keys(email.mailboxIds ?? {})
    .map((id) => set?.byId.get(id))
    .filter((box) => box && box.role !== 'inbox')
    .map((box) => mailboxName(box));
}

/** Mark the open messages read per the setting: right away, after a few seconds, or never. */
function useMarkRead(account: string, emailId: string, members: readonly Email[], expanded: ReadonlySet<string>): void {
  useEffect(() => {
    const delay = MARK_DELAY[actPrefs().markRead] ?? null;
    if (delay === null || !members.length) return undefined;
    const timer = setTimeout(() => {
      const unread = members.filter((item) => expanded.has(item.id) && !has(item.keywords, KEYWORD.seen));
      if (!unread.length) return;
      applyUpdates(account, new Map(unread.map((item) => [item.id, { [`keywords/${KEYWORD.seen}`]: true }])), t('mail.done.markedRead', { count: unread.length }));
    }, delay);
    return () => clearTimeout(timer);
  }, [account, emailId, members.length, expanded]);
}

interface BarProps {
  readonly route: MailRoute;
  readonly ctx: ActionContext;
  readonly prev: string | undefined;
  readonly next: string | undefined;
  readonly onOpen: (key: string | undefined) => void;
  readonly onClose: () => void;
}

/** Back, the message's actions, newer/older, and split/full view. */
function ReaderBar({ route, ctx, prev, next, onOpen, onClose }: BarProps) {
  const phone = useBreakpoint() === 'phone';
  const full = route.reader === 'full';
  return (
    <div class="mail-reader-bar" role="toolbar" aria-label={t('mail.reader.toolbar')}>
      <IconButton icon={phone ? 'arrow-left' : 'x'} label={t('mail.reader.back')} shortcut="U" onClick={onClose} />
      {toolbarFor(ctx).map((def) => (
        <IconButton key={def.id} icon={def.icon ?? 'circle'} label={t(def.label)} onClick={() => void runAction(def, ctx)} />
      ))}
      <span class="flex-1" />
      <IconButton icon="chevron-up" label={t('mail.reader.newer')} shortcut="K" disabled={!prev} onClick={() => onOpen(prev)} />
      <IconButton icon="chevron-down" label={t('mail.reader.older')} shortcut="J" disabled={!next} onClick={() => onOpen(next)} />
      {phone ? null : <IconButton icon={full ? 'minimize-2' : 'maximize-2'} label={full ? t('mail.reader.split') : t('mail.reader.full')} onClick={() => go(route, { reader: full ? null : 'full' })} />}
    </div>
  );
}

/** Reply, Reply all and Forward under the conversation (to its newest message). */
function ReplyBar({ route, account, emailId }: Readonly<{ route: MailRoute; account: string; emailId: string }>) {
  return (
    <div class="mail-reader-reply">
      <Button variant="secondary" icon="reply" onClick={() => compose(route, 'reply', account, emailId)}>
        {t('mail.action.reply')}
      </Button>
      <Button variant="secondary" icon="reply-all" onClick={() => compose(route, 'replyAll', account, emailId)}>
        {t('mail.action.replyAll')}
      </Button>
      <Button variant="secondary" icon="forward" onClick={() => compose(route, 'forward', account, emailId)}>
        {t('mail.action.forward')}
      </Button>
    </div>
  );
}

const toggled = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => {
  const out = new Set(set);
  if (out.has(id)) out.delete(id);
  else out.add(id);
  return out;
};

/** The conversation's message ids (just this one when conversations are off). */
function useMemberIds(account: string, email: Email | null | undefined, emailId: string): readonly string[] {
  const threadId = getSetting<boolean>('mail.conversations') ? (email?.threadId ?? null) : null;
  const { record: thread } = useRecord<Thread>(threadId ? whereOf(account, 'Thread') : null, threadId, ['emailIds']);
  return threadId && thread?.emailIds?.length ? thread.emailIds : [emailId];
}

/** The messages to show, and the deleted ones left out (shown on request, or when looking in Trash). */
function conversationOf(all: readonly Email[], emailId: string, trash: string | undefined, inTrash: boolean, showHidden: boolean): { members: readonly Email[]; deleted: readonly Email[] } {
  const deleted = inTrash ? [] : all.filter((item) => onlyIn(item, trash) && item.id !== emailId);
  return { members: showHidden ? all : all.filter((item) => !deleted.includes(item)), deleted };
}

/** The rows above and below this one in the list, as row keys. */
function neighbours(listed: readonly string[], key: string): { prev: string | undefined; next: string | undefined } {
  const here = listed.indexOf(key);
  if (here < 0) return { prev: undefined, next: undefined };
  return { prev: listed[here - 1], next: listed[here + 1] };
}

/** Open a row from the list ("account\nemail id"); `current` is the account the list is showing. */
function openRow(route: MailRoute, key: string | undefined, current: string): void {
  if (!key) return;
  const at = key.indexOf('\n');
  const keyAccount = key.slice(0, at);
  go(route, { email: key.slice(at + 1), emailAccount: keyAccount === current ? null : keyAccount });
}

function ReaderHead({ email, set, count }: Readonly<{ email: Email; set: MailboxSet | undefined; count: number }>) {
  return (
    <header class="mail-reader-head">
      <h2 class="mail-reader-subject">{(email.subject ?? '').trim() || t('mail.list.noSubject')}</h2>
      <div class="mail-reader-meta">
        {folderNames(email, set).map((name) => (
          <span key={name} class="mail-folder-chip">
            {name}
          </span>
        ))}
        {count > 1 ? <span class="mail-reader-count">{t('mail.list.messages', { count })}</span> : null}
      </div>
    </header>
  );
}

interface CardsProps {
  readonly route: MailRoute;
  readonly account: string;
  readonly emailId: string;
  readonly members: readonly Email[];
  readonly expanded: ReadonlySet<string>;
  readonly onToggle: (id: string) => void;
  /** Read messages folded into "N more" (it takes two or more to fold). */
  readonly middle: readonly Email[];
  readonly onOpenMiddle: () => void;
  readonly me: ReadonlySet<string>;
  readonly set: MailboxSet | undefined;
}

function ConversationCards({ route, account, emailId, members, expanded, onToggle, middle, onOpenMiddle, me, set }: CardsProps) {
  const folded = new Set(middle.length > 1 ? middle.map((item) => item.id) : []);
  return (
    <div class="mail-reader-cards">
      {members.map((item, index) => {
        if (!folded.has(item.id)) {
          return <MessageCard key={item.id} route={route} account={account} email={item} expanded={expanded.has(item.id)} onToggle={() => onToggle(item.id)} me={me} set={set} focus={item.id === emailId && index > 0} />;
        }
        if (middle[0]?.id !== item.id) return null;
        return (
          <button key="more" type="button" class="mail-more-pill" onClick={onOpenMiddle}>
            {t('mail.reader.more', { count: middle.length })}
          </button>
        );
      })}
    </div>
  );
}

export function Reader({ route, account, emailId, sets, me, onClose }: Readonly<ReaderProps>) {
  const where = whereOf(account, 'Email');
  const { record: email, status, error } = useRecord<Email>(where, emailId, DETAIL_PROPS);
  const memberIds = useMemberIds(account, email, emailId);
  useWatch(where, memberIds, DETAIL_PROPS);
  const engine = getEngine();
  const set = sets.get(account);
  const trash = set?.byRole.get('trash')?.id;
  const junkBox = set?.byRole.get('junk')?.id;
  const viewing = mailView.value;
  const [showHidden, setShowHidden] = useState(false);
  const all = memberIds.map((id) => engine.record<Email>(where, id).value).filter((item): item is Email => !!item);
  const { members, deleted } = conversationOf(all, emailId, trash, !!trash && viewing?.folder === trash, showHidden);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [middleOpen, setMiddleOpen] = useState(false);
  const opened = useRef<string | null>(null);

  useEffect(() => {
    const conversation = `${account}\n${email?.threadId ?? emailId}`;
    if (!members.length || opened.current === conversation) return;
    opened.current = conversation;
    setExpanded(startOpen(members, emailId));
    setMiddleOpen(false);
    setShowHidden(false);
  }, [members.length, emailId, email?.threadId]);
  useMarkRead(account, emailId, members, expanded);
  useEffect(() => () => stopReading(), [emailId]);

  if (status === 'error' && !email) return <ErrorState title={t('mail.reader.failed')} body={error?.message} onRetry={() => go(route, {}, { replace: true })} />;
  if (email === null) return <EmptyState icon="mail-x" title={t('mail.reader.gone')} body={t('mail.reader.goneHint')} action={<Button onClick={onClose}>{t('mail.reader.back')}</Button>} />;
  if (!email) return <div class="mail-reader"><Skeleton lines={8} avatar /></div>;

  const { prev, next } = neighbours(viewing?.listed ?? [], rowKey(account, emailId));
  const ctx = { ...actionContext.value, selection: refsFor([rowKey(account, emailId)]) };
  const someJunk = !!junkBox && members.length > 1 && members.some((item) => has(item.mailboxIds, junkBox));

  return (
    <div class="mail-reader" data-full={route.reader === 'full' ? '' : undefined}>
      <ReaderBar route={route} ctx={ctx} prev={prev} next={next} onOpen={(key) => openRow(route, key, viewing?.account ?? account)} onClose={onClose} />
      <div class="mail-reader-scroll">
        <ReaderHead email={email} set={set} count={members.length} />
        {someJunk ? <p class="mail-reader-note">{t('mail.reader.someJunk')}</p> : null}
        <ConversationCards
          route={route}
          account={account}
          emailId={emailId}
          members={members}
          expanded={expanded}
          onToggle={(id) => setExpanded((old) => toggled(old, id))}
          middle={foldedMiddle(members, expanded, middleOpen)}
          onOpenMiddle={() => setMiddleOpen(true)}
          me={me}
          set={set}
        />
        {deleted.length > 0 && !showHidden ? (
          <button type="button" class="mail-more-pill" onClick={() => setShowHidden(true)}>
            {t('mail.reader.deletedHidden', { count: deleted.length })}
          </button>
        ) : null}
        <ReplyBar route={route} account={account} emailId={members.at(-1)?.id ?? emailId} />
      </div>
    </div>
  );
}
