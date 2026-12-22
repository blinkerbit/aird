// The reading pane: one conversation (or message), oldest first. Unread
// messages, the newest and the one opened start expanded; older read ones
// fold to a line, and a long middle folds to "N more". Each message has its
// sender details, banners (junk, forged sender, images, unsubscribe), body,
// attachments and its own reply buttons.
import type { ComponentChildren, Ref, VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine, useRecord } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { ErrorState, Skeleton, EmptyState } from '@kit/states';
import { Tooltip } from '@kit/tooltip';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { toneClass } from '@kit/tokens';
import { useBreakpoint } from '@kit/layout';
import { getAction, runAction, actionContext, shortcutLabels } from '@actions';
import type { ActionContext, ActionDef } from '@contracts/actions';
import { t, getSetting, setSetting } from '@shell';
import { DETAIL_PROPS } from '../data/props';
import type { Body } from '../data/bodies';
import { autoKeyOf, has, KEYWORD, whereOf, type Email, type EmailAddress, type EmailBodyPart, type Thread } from '../data/types';
import type { MailboxSet } from '../data/mailboxes';
import { mailboxName } from '../data/mailboxes';
import { applyUpdates } from '../data/mutate';
import { useWatch } from '../data/watch';
import { go, type MailRoute } from '../state/route';
import { mailView, rowKey } from '../state/context';
import { elsewhereEntries, emailRef, useElsewhere } from '../state/elsewhere';
import type { ComposeMode } from '../state/compose-route';
import { popOutMessage } from '../state/windows';
import { actPrefs, tagRefs } from '../state/prefs';
import { addressLabel, fullTime, shortTime, userTags } from '../list/MailRow';
import { darkTheme, MessageBody } from './MessageBody';
import { Attachments } from './Attachments';
import { visibleAttachments } from './attachments-data';
import { isEncryptedMail } from '../e2ee/hooks';
import { EncryptedReaderPart } from '../e2ee/ui';
import { importance, listInfo, listName, looksForged, verifiedSender } from './headers';
import { showImagesFor } from './images';
import { printMessage, readAloud, speaking, stopReading } from './tools';
import { canTranslate, isTranslated } from './translate';
import { setFrameDoc } from './docs';
import { MessageDetails } from './details';
import { Person, useContactsFor } from './people';
import { FirstTimeNote, OfflineBanner, PhishingBanner, ReceiptBanner, ScheduledBanner, receiptAsker, reportPhishing, unsubscribe } from './banners';
import { PhoneBar, Position } from './nav';
import { ReplyArea, replyTo } from './reply';
import { ReadAloudBar } from './aloud';
import { maskOn, ReadingMask } from './mask';
import type { FrameLook } from './frame';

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

/** Reply, forward and the rest open the composer the way the settings ask (docked in the reader for replies). */
function compose(route: MailRoute, mode: ComposeMode, account: string, emailId: string): void {
  replyTo(route, mode, account, emailId);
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

/** How one message is shown, over the settings: light or dark (null: as set), reader view. */
interface CardLook {
  readonly dark: boolean | null;
  readonly readerView: boolean;
}

export interface MenuState {
  readonly plain: boolean;
  readonly setPlain: (on: boolean) => void;
  readonly frameDoc: { readonly current: Document | null };
  readonly look: CardLook;
  readonly setLook: (look: CardLook) => void;
  /** Inline pictures the body shows (left out of the printed attachment list). */
  readonly shown: ReadonlySet<string> | null;
  readonly set: MailboxSet | undefined;
}

/** Light or dark for this message, when the app is dark (the per-message toggle). */
function darkEntry(view: MenuState): MenuEntry[] {
  if (!darkTheme()) return [];
  const dark = view.look.dark ?? getSetting<boolean>('mail.reader_dark') === true;
  return [{ id: 'dark', label: dark ? t('mail.reader.showLight') : t('mail.reader.showDark'), icon: dark ? 'sun' : 'moon', run: () => view.setLook({ ...view.look, dark: !dark }) }];
}

/** Translate, or say why not: the browser has no built-in translator. */
function translateEntry(view: MenuState, run: RunAction): MenuEntry {
  const supported = canTranslate();
  const translated = !!view.frameDoc.current && isTranslated(view.frameDoc.current);
  return {
    id: 'translate',
    label: translated ? t('mail.translate.showOriginal') : t('mail.action.translate'),
    icon: 'languages',
    disabled: !supported,
    ...(supported ? {} : { hint: t('mail.translate.unsupported') }),
    run: () => run('mail.translate'),
  };
}

/** Turn the message into a calendar event (its dialog loads when asked for). */
async function turnInto(account: string, email: Email): Promise<void> {
  const { turnIntoEvent } = await import('./turn-into');
  await turnIntoEvent(account, email);
}

/** The message's own menu: the ways to reply, how to view it, and the rarer actions (other sections' ones too: "Add to list"). */
export function cardMenu(route: MailRoute, account: string, email: Email, view: MenuState, run: RunAction): MenuEntry[] {
  const from = email.from?.[0];
  // peek: the menu doesn't follow the selection; it acts on this message.
  const here = { ...actionContext.peek(), selection: [emailRef(account, email.id, email.subject ?? null)] };
  const reply = (mode: ComposeMode) => () => compose(route, mode, account, email.id);
  const key = rowKey(account, email.id);
  const reading = speaking.value?.key === key;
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
    { id: 'readerView', label: t('mail.reader.readerView'), icon: 'book-open-text', checked: view.look.readerView, run: () => view.setLook({ ...view.look, readerView: !view.look.readerView }) },
    ...darkEntry(view),
    { id: 'mask', label: t('mail.reader.readingMask'), icon: 'scan-line', checked: getSetting<boolean>('mail.reading_mask') === true, run: () => setSetting('mail.reading_mask', getSetting<boolean>('mail.reading_mask') !== true) },
    ...(route.solo ? [] : [{ id: 'window', label: t('mail.action.openNewWindow'), icon: 'external-link', run: () => popOutMessage(account, email.id) }]),
    { id: 'print', label: t('mail.action.print'), icon: 'printer', shortcut: shortcutLabels(getAction('mail.print')?.shortcut).join(' '), run: () => printMessage(account, email, view.frameDoc.current, view.shown) },
    { id: 'aloud', label: reading ? t('mail.aloud.stop') : t('mail.action.readAloud'), icon: reading ? 'square-stop' : 'volume-2', run: () => readAloud(view.frameDoc.current, email, key) },
    translateEntry(view, run),
    { id: 'event', label: t('mail.turnInto.menu'), icon: 'calendar-plus', run: () => turnInto(account, email) },
    ...elsewhereEntries(here),
    { id: 'original', label: t('mail.action.showOriginal'), icon: 'file-code', run: () => run('mail.showOriginal') },
    { id: 'eml', label: t('mail.action.download'), icon: 'download', run: () => run('mail.download') },
    { kind: 'separator' },
    { id: 'phishing', label: t('mail.phishing.report'), icon: 'shield-alert', danger: true, disabled: has(email.keywords, KEYWORD.phishing), run: () => reportPhishing(account, email, view.set) },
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
  readonly set: MailboxSet | undefined;
}

const domainOf = (address: string | undefined) => (address ?? '').split('@').pop()?.toLowerCase() ?? '';

/** Badges by the sender: from outside the organisation, verified by the mail server (or not), and importance. */
function SenderBadges({ email, me }: Readonly<{ email: Email; me: ReadonlySet<string> }>) {
  const from = email.from?.[0]?.email;
  const own = new Set([...me].map(domainOf));
  const external = !!from && own.size > 0 && !own.has(domainOf(from));
  const verified = verifiedSender(email);
  const forged = !verified && looksForged(email);
  const level = importance(email);
  return (
    <span class="mail-card-badges">
      {external ? (
        <Tooltip label={t('mail.badge.externalHint', { domain: domainOf(from) })}>
          <span class="mail-badge" data-tone="info" tabIndex={0}>
            {t('mail.badge.external')}
          </span>
        </Tooltip>
      ) : null}
      {verified ? (
        <Tooltip label={t('mail.badge.verifiedHint', { domain: domainOf(from) })}>
          <span class="mail-badge" data-tone="success" tabIndex={0}>
            <Icon name="badge-check" size={12} /> {t('mail.badge.verified')}
          </span>
        </Tooltip>
      ) : null}
      {forged ? (
        <span class="mail-badge" data-tone="error">
          <Icon name="triangle-alert" size={12} /> {t('mail.badge.unverified')}
        </span>
      ) : null}
      {level ? (
        <span class="mail-badge" data-tone={level === 'high' ? 'warning' : 'neutral'}>
          {level === 'high' ? <Icon name="alert-circle" size={12} /> : null} {level === 'high' ? t('mail.state.highPriority') : t('mail.badge.lowImportance')}
        </span>
      ) : null}
    </span>
  );
}

/** Sender (a name that opens their card), their address, badges, Unsubscribe, who else it went to (opens the details) and the mailing list. */
function CardWho({ account, email, me, details, onDetails, set }: WhoProps) {
  const from = email.from?.[0];
  const name = addressLabel(from);
  const list = listInfo(email);
  const listLabel = list ? listName(list) : null;
  const leave = () => void unsubscribe(account, email, set).catch(() => toast({ message: t('mail.unsubscribe.error'), tone: 'error' }));
  useContactsFor([...(email.from ?? []), ...(email.replyTo ?? []), ...(email.to ?? []).slice(0, 8), ...(email.cc ?? []).slice(0, 8)]);
  return (
    <div class="mail-card-who-block">
      <div class="mail-card-line">
        {from ? (
          <Person person={from} class="mail-card-name">
            {name || t('mail.list.unknownSender')}
          </Person>
        ) : (
          <span class="mail-card-name">{t('mail.list.unknownSender')}</span>
        )}
        {from?.email && from.email !== name ? <span class="mail-card-address">&lt;{from.email}&gt;</span> : null}
        <SenderBadges email={email} me={me} />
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
  // Yours, then the automatic ones (quiet ✦ chips, unless Profile → Tags hides them).
  const list = userTags(email, tagRefs());
  if (!list.length) return null;
  return (
    <div class="mail-card-tags">
      {list.map((tag) => {
        const automatic = autoKeyOf(tag.jmapKeyword ?? tag.id) !== null;
        return (
          <span key={tag.id} class={cx('mail-tag', automatic ? 'mail-tag-auto' : toneClass(tag.color))} title={automatic ? t('tags.auto.chipTitle') : undefined}>
            {tag.name}
          </span>
        );
      })}
    </div>
  );
}

interface BannerProps {
  readonly account: string;
  readonly email: Email;
  readonly junk: boolean;
  readonly phishing: boolean;
  readonly run: RunAction;
  readonly set: MailboxSet | undefined;
  readonly me: ReadonlySet<string>;
}

/** Phishing, junk, a forged sender, a scheduled send, being offline, a read-receipt request, a first-time sender. */
function CardBanners({ account, email, junk, phishing, run, set, me }: Readonly<BannerProps>) {
  const asker = receiptAsker(email, getSetting<string>('mail.receipts'));
  return (
    <>
      <OfflineBanner />
      {phishing ? <PhishingBanner account={account} email={email} /> : null}
      {junk && !phishing ? (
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
      <ScheduledBanner account={account} email={email} set={set} />
      {asker ? <ReceiptBanner account={account} email={email} asker={asker} /> : null}
      {junk || phishing ? null : <FirstTimeNote account={account} email={email} me={me} />}
    </>
  );
}

/** A part of the reader loaded only when a message needs it (an invitation, travel cards). */
function useModule<T>(load: () => Promise<T>, when: boolean): T | null {
  const [module, setModule] = useState<T | null>(null);
  useEffect(() => {
    if (!when || module) return undefined;
    let live = true;
    void load().then((loaded) => live && setModule(loaded));
    return () => {
      live = false;
    };
  }, [when]);
  return module;
}

/** The calendar part of a message (an invitation, an .ics file), if any. */
const calendarPartOf = (email: Email): EmailBodyPart | undefined =>
  (email.attachments ?? []).find((part) => !!part.blobId && (/^(?:text\/calendar|application\/ics)$/i.test(part.type ?? '') || /\.ics$/i.test(part.name ?? '')));

/** The message's own look over the settings. */
const lookOver = (look: CardLook): Partial<FrameLook> => ({ ...(look.dark === null ? {} : { dark: look.dark }), ...(look.readerView ? { readerView: true } : {}) });

function MessageCard({ route, account, email, expanded, onToggle, me, set, focus }: Readonly<CardProps>) {
  const [details, setDetails] = useState(false);
  const [images, setImages] = useState(false);
  const [plain, setPlain] = useState(() => getSetting<boolean>('mail.plain_view') === true);
  const [look, setLook] = useState<CardLook>({ dark: null, readerView: false });
  const [hover, setHover] = useState<string | null>(null);
  const [shown, setShown] = useState<ReadonlySet<string> | null>(null);
  const [body, setBody] = useState<Body | null>(null);
  const frameDoc = useRef<Document | null>(null);
  const card = useRef<HTMLElement>(null);
  const from = email.from?.[0];
  const junkBox = set?.byRole.get('junk')?.id;
  const junk = has(email.keywords, KEYWORD.junk) || (!!junkBox && has(email.mailboxIds, junkBox));
  const phishing = has(email.keywords, KEYWORD.phishing);
  const showImages = !phishing && (images || showImagesFor(from?.email, junk));
  // Pictures the body shows aren't offered again as attachments.
  const attachments = visibleAttachments(email.attachments, shown);
  // Encrypted mail lists the files that were inside it instead (e2ee/Extras).
  const encrypted = isEncryptedMail(email);
  const calendarPart = calendarPartOf(email);
  const invite = useModule(() => import('./invite'), expanded && !!calendarPart && !junk && !phishing);
  // Travel and order cards only for senders the mail server vouched for.
  const travel = useModule(() => import('./cards'), !!body && /application\/ld\+json/i.test(body.html) && verifiedSender(email) && !junk && !phishing);

  useEffect(() => {
    if (focus) card.current?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  const run = (id: string) => {
    const def = getAction(id);
    if (def) void runAction(def, { ...actionContext.value, selection: [emailRef(account, email.id, email.subject ?? null)] });
  };

  if (!expanded) return <FoldedCard email={email} me={me} cardRef={card} onToggle={onToggle} />;

  const name = addressLabel(from);
  return (
    <article ref={card} class={cx('mail-card', (junk || phishing) && 'mail-card-junk')} aria-label={t('mail.reader.messageFrom', { name })}>
      <header class="mail-card-head">
        <button type="button" class="mail-card-avatar" onClick={onToggle} aria-expanded="true" aria-label={t('mail.reader.collapse')}>
          <Avatar person={{ name, email: from?.email }} size={36} />
        </button>
        <CardWho account={account} email={email} me={me} details={details} onDetails={() => setDetails(!details)} set={set} />
        <CardTools route={route} account={account} email={email} menu={cardMenu(route, account, email, { plain, setPlain, frameDoc, look, setLook, shown, set }, run)} run={run} />
      </header>
      {details ? <MessageDetails email={email} /> : null}
      <CardTags email={email} />
      <CardBanners account={account} email={email} junk={junk} phishing={phishing} run={run} set={set} me={me} />
      {invite && calendarPart ? <invite.InviteCard account={account} part={calendarPart} /> : null}
      {travel && body ? <travel.TravelCards html={body.html} /> : null}
      <MessageBody
        account={account}
        emailId={email.id}
        sender={from?.email}
        title={t('mail.reader.messageFrom', { name })}
        junk={junk}
        phishing={phishing}
        showImages={showImages}
        onShowImages={() => setImages(true)}
        plain={plain}
        look={lookOver(look)}
        onHover={setHover}
        onInlineShown={setShown}
        onBody={setBody}
        onDocument={(doc) => {
          frameDoc.current = doc;
          setFrameDoc(rowKey(account, email.id), doc);
        }}
      />
      {encrypted ? <EncryptedReaderPart account={account} email={email} /> : <Attachments account={account} parts={attachments} subject={email.subject ?? ''} emailId={email.id} />}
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

/** How long after opening a conversation what starts open may still change as its messages load. */
const SETTLE_MS = 3000;

/** Whether two messages are in a folder together. */
function shareFolder(one: Email, other: Email): boolean {
  return Object.keys(one.mailboxIds ?? {}).some((box) => has(other.mailboxIds, box));
}

/**
 * Messages that start open: the one asked for, unread ones and drafts, and the
 * newest. A list row stands for its conversation's newest message in that
 * folder; when a newer message shares a folder with the one asked for, the row
 * was out of date (the reply arrived as it was clicked), so the older one
 * doesn't stay open just for being asked for.
 */
export function startOpen(members: readonly Email[], emailId: string): Set<string> {
  const open = new Set<string>();
  const at = members.findIndex((item) => item.id === emailId);
  const asked = members[at];
  if (!asked || !members.slice(at + 1).some((later) => shareFolder(later, asked))) open.add(emailId);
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
  readonly listed: readonly string[];
  readonly openKey: string;
}

/** Back, the message's actions (with their names when asked), "3 of 120", newer/older, and split/full view. */
function ReaderBar({ route, ctx, prev, next, onOpen, onClose, listed, openKey }: BarProps) {
  const phone = useBreakpoint() === 'phone';
  const full = route.reader === 'full';
  const labels = !phone && getSetting<boolean>('mail.toolbar_labels') === true;
  return (
    <div class="mail-reader-bar" role="toolbar" aria-label={t('mail.reader.toolbar')} data-labels={labels ? '' : undefined}>
      <IconButton icon={phone ? 'arrow-left' : 'x'} label={t('mail.reader.back')} shortcut="U" onClick={onClose} />
      {toolbarFor(ctx).map((def) =>
        labels ? (
          <Button key={def.id} size="sm" variant="ghost" icon={def.icon ?? 'circle'} onClick={() => void runAction(def, ctx)}>
            {t(def.label)}
          </Button>
        ) : (
          <IconButton key={def.id} icon={def.icon ?? 'circle'} label={t(def.label)} onClick={() => void runAction(def, ctx)} />
        ),
      )}
      <span class="flex-1" />
      <Position listed={listed} rowKey={openKey} />
      <IconButton icon="chevron-up" label={t('mail.reader.newer')} shortcut="K" disabled={!prev} onClick={() => onOpen(prev)} />
      <IconButton icon="chevron-down" label={t('mail.reader.older')} shortcut="J" disabled={!next} onClick={() => onOpen(next)} />
      {phone ? null : <IconButton icon={full ? 'minimize-2' : 'maximize-2'} label={full ? t('mail.reader.split') : t('mail.reader.full')} onClick={() => go(route, { reader: full ? null : 'full' })} />}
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
  useElsewhere();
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
  const phone = useBreakpoint() === 'phone';

  // Which messages start open is worked out when a conversation opens, and
  // again while it is still loading (its other messages, a reply the list
  // hadn't shown yet), until the person opens or folds one or it settles.
  const complete = all.length === memberIds.length;
  const touched = useRef(false);
  const openedAt = useRef(0);
  useEffect(() => {
    const conversation = `${account}\n${email?.threadId ?? emailId}`;
    const stamp = `${conversation}\n${emailId}\n${memberIds.join(',')}\n${complete ? 'all' : 'some'}`;
    if (!members.length || opened.current === stamp) return;
    const same = opened.current?.startsWith(`${conversation}\n${emailId}\n`) ?? false;
    const settled = touched.current || Date.now() - openedAt.current > SETTLE_MS;
    opened.current = stamp;
    if (same && settled) return;
    if (!same) {
      openedAt.current = Date.now();
      touched.current = false;
      setMiddleOpen(false);
      setShowHidden(false);
    }
    setExpanded(startOpen(members, emailId));
  }, [members.length, emailId, email?.threadId, complete, memberIds.join(',')]);
  useMarkRead(account, emailId, members, expanded);
  useEffect(() => () => stopReading(), [emailId]);

  if (status === 'error' && !email) return <ErrorState title={t('mail.reader.failed')} body={error?.message} onRetry={() => go(route, {}, { replace: true })} />;
  if (email === null) return <EmptyState icon="mail-x" title={t('mail.reader.gone')} body={t('mail.reader.goneHint')} action={<Button onClick={onClose}>{t('mail.reader.back')}</Button>} />;
  if (!email) return <div class="mail-reader"><Skeleton lines={8} avatar /></div>;

  const openKey = rowKey(account, emailId);
  const listed = viewing?.listed ?? [];
  const { prev, next } = neighbours(listed, openKey);
  const ctx = { ...actionContext.value, selection: [emailRef(account, emailId, email.subject ?? null)] };
  const someJunk = !!junkBox && members.length > 1 && members.some((item) => has(item.mailboxIds, junkBox));
  const newest = members.at(-1) ?? email;
  const open = (key: string | undefined) => openRow(route, key, viewing?.account ?? account);
  const bar = <ReaderBar route={route} ctx={ctx} prev={prev} next={next} onOpen={open} onClose={onClose} listed={listed} openKey={openKey} />;
  const phoneBar = phone ? <PhoneBar prev={prev} next={next} onOpen={open} onReply={(mode) => compose(route, mode, account, newest.id)} /> : null;

  return (
    <ReaderLayout route={route} bar={bar} phoneBar={phoneBar}>
      <ReaderHead email={email} set={set} count={members.length} />
      {someJunk ? <p class="mail-reader-note">{t('mail.reader.someJunk')}</p> : null}
      <ConversationCards
        route={route}
        account={account}
        emailId={emailId}
        members={members}
        expanded={expanded}
        onToggle={(id) => {
          touched.current = true;
          setExpanded((old) => toggled(old, id));
        }}
        middle={foldedMiddle(members, expanded, middleOpen)}
        onOpenMiddle={() => {
          touched.current = true;
          setMiddleOpen(true);
        }}
        me={me}
        set={set}
      />
      {deleted.length > 0 && !showHidden ? (
        <button type="button" class="mail-more-pill" onClick={() => setShowHidden(true)}>
          {t('mail.reader.deletedHidden', { count: deleted.length })}
        </button>
      ) : null}
      <ReplyArea route={route} account={account} emailId={newest.id} name={addressLabel(newest.from?.[0])} sets={sets} />
    </ReaderLayout>
  );
}

interface LayoutProps {
  readonly route: MailRoute;
  readonly bar: VNode;
  /** The bar along the bottom on phones (null elsewhere). */
  readonly phoneBar: VNode | null;
  readonly children: ComponentChildren;
}

/**
 * The reader around the messages: the toolbar (at the top, or the bottom on
 * tablets and desktops when asked), the read-aloud bar, the reading mask, a
 * comfortable column when asked, and the phone bar.
 */
function ReaderLayout({ route, bar, phoneBar, children }: LayoutProps) {
  const bottom = !phoneBar && getSetting<string>('mail.toolbar_position') === 'bottom';
  const column = getSetting<string>('mail.reader_column') === 'comfortable' ? 'comfortable' : undefined;
  return (
    <div class="mail-reader" data-full={route.reader === 'full' ? '' : undefined} data-column={column} data-toolbar={bottom ? 'bottom' : undefined}>
      {bottom ? null : bar}
      <ReadAloudBar />
      {maskOn() ? <ReadingMask /> : null}
      <div class="mail-reader-scroll">{children}</div>
      {bottom ? bar : null}
      {phoneBar}
    </div>
  );
}
