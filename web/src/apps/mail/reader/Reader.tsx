// The reading pane: one conversation (or message), oldest first. Unread
// messages, the newest and the one opened start expanded; older read ones
// fold to a line, and a long middle folds to "N more". Each message has its
// sender details, banners (junk, forged sender, images, unsubscribe), body,
// attachments and its own reply buttons.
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

function DetailsTable({ email, me }: Readonly<{ email: Email; me: ReadonlySet<string> }>) {
  const auth = authResults(email);
  const rows: [string, string][] = [
    [t('mail.details.from'), (email.from ?? []).map((a) => `${addressLabel(a)} <${a.email}>`).join(', ')],
    [t('mail.details.replyTo'), (email.replyTo ?? []).map((a) => a.email).join(', ')],
    [t('mail.details.to'), people(email.to, me)],
    [t('mail.details.cc'), people(email.cc, me)],
    [t('mail.details.bcc'), people(email.bcc, me)],
    [t('mail.details.date'), email.sentAt ? fullTime(Date.parse(email.sentAt)) : email.receivedAt ? fullTime(Date.parse(email.receivedAt)) : ''],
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

function MessageCard({ route, account, email, expanded, onToggle, me, set, focus }: Readonly<CardProps>) {
  const [details, setDetails] = useState(false);
  const [images, setImages] = useState(false);
  const [plain, setPlain] = useState(() => getSetting<boolean>('mail.plain_view'));
  const [hover, setHover] = useState<string | null>(null);
  const frameDoc = useRef<Document | null>(null);
  const card = useRef<HTMLElement>(null);
  const from = email.from?.[0];
  const junkBox = set?.byRole.get('junk')?.id;
  const junk = has(email.keywords, KEYWORD.junk) || (!!junkBox && has(email.mailboxIds, junkBox));
  const draft = has(email.keywords, KEYWORD.draft);
  const at = email.receivedAt ? Date.parse(email.receivedAt) : null;
  const list = listInfo(email);
  const forged = looksForged(email);
  const showImages = images || showImagesFor(from?.email, junk);
  const receipt = receiptTo(email);
  const priority = importance(email);
  const tags = tagRefs();
  const userTags = Object.keys(email.keywords ?? {}).filter((keyword) => email.keywords?.[keyword] && !SYSTEM_KEYWORDS.has(keyword.toLowerCase()));
  const inlineCids = useMemo(() => new Set<string>(), [email.id]);
  const attachments = visibleAttachments(email.attachments, inlineCids);
  const starred = has(email.keywords, KEYWORD.flagged);

  useEffect(() => {
    if (focus) card.current?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  const run = (id: string) => {
    const def = getAction(id);
    if (def) void runAction(def, { ...actionContext.value, selection: [{ kind: 'mail.email', id: email.id, accountId: account }] });
  };

  const more: MenuEntry[] = [
    { id: 'reply', label: t('mail.action.reply'), icon: 'reply', run: () => compose(route, 'reply', account, email.id) },
    { id: 'replyAll', label: t('mail.action.replyAll'), icon: 'reply-all', run: () => compose(route, 'replyAll', account, email.id) },
    { id: 'forward', label: t('mail.action.forward'), icon: 'forward', run: () => compose(route, 'forward', account, email.id) },
    { id: 'redirect', label: t('mail.action.redirect'), icon: 'corner-up-right', run: () => compose(route, 'redirect', account, email.id) },
    { id: 'editAsNew', label: t('mail.action.editAsNew'), icon: 'copy', run: () => compose(route, 'editAsNew', account, email.id) },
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
    { id: 'plain', label: plain ? t('mail.reader.showFormatted') : t('mail.reader.showPlain'), icon: 'type', run: () => setPlain(!plain) },
    { id: 'print', label: t('mail.action.print'), icon: 'printer', run: () => printMessage(account, email, frameDoc.current) },
    { id: 'aloud', label: t('mail.action.readAloud'), icon: 'volume-2', run: () => readAloud(frameDoc.current, email) },
    { id: 'translate', label: t('mail.action.translate'), icon: 'languages', run: () => run('mail.translate') },
    { id: 'original', label: t('mail.action.showOriginal'), icon: 'file-code', run: () => run('mail.showOriginal') },
    { id: 'eml', label: t('mail.action.download'), icon: 'download', run: () => run('mail.download') },
    { kind: 'separator' },
    { id: 'filter', label: t('mail.action.filterLike'), icon: 'filter', run: () => run('mail.filterLike') },
    { id: 'block', label: t('mail.action.blockSender', { sender: addressLabel(from) }), icon: 'ban', danger: true, run: () => run('mail.blockSender') },
    { id: 'delete', label: t('mail.action.deleteMessage'), icon: 'trash', danger: true, run: () => run('mail.deleteMessage') },
  ];

  if (!expanded) {
    return (
      <article ref={card} class="mail-card mail-card-folded" aria-label={t('mail.reader.messageFrom', { name: addressLabel(from) })}>
        <button type="button" class="mail-card-fold-btn" aria-expanded="false" onClick={onToggle}>
          <Avatar person={{ name: addressLabel(from), email: from?.email }} size={28} />
          <span class={cx('mail-card-who', !has(email.keywords, KEYWORD.seen) && 'font-semibold')}>{me.has((from?.email ?? '').toLowerCase()) ? t('mail.list.me') : addressLabel(from)}</span>
          {draft ? <span class="mail-draft">{t('mail.state.draft')}</span> : null}
          <span class="mail-card-preview">{email.preview}</span>
          {email.hasAttachment ? <Icon name="paperclip" size={14} label={t('mail.state.attachment')} /> : null}
          {at ? <time dateTime={email.receivedAt}>{shortTime(at, Date.now())}</time> : null}
        </button>
      </article>
    );
  }

  return (
    <article ref={card} class={cx('mail-card', junk && 'mail-card-junk')} aria-label={t('mail.reader.messageFrom', { name: addressLabel(from) })}>
      <header class="mail-card-head">
        <button type="button" class="mail-card-avatar" onClick={onToggle} aria-expanded="true" aria-label={t('mail.reader.collapse')}>
          <Avatar person={{ name: addressLabel(from), email: from?.email }} size={36} />
        </button>
        <div class="mail-card-who-block">
          <div class="mail-card-line">
            <span class="mail-card-name">{addressLabel(from) || t('mail.list.unknownSender')}</span>
            {from?.email && from.email !== addressLabel(from) ? <span class="mail-card-address">&lt;{from.email}&gt;</span> : null}
            {list ? (
              <button type="button" class="mail-unsub" onClick={() => void unsubscribe(account, email).catch(() => toast({ message: t('mail.unsubscribe.error'), tone: 'error' }))}>
                {t('mail.unsubscribe.button')}
              </button>
            ) : null}
          </div>
          <button type="button" class="mail-card-to" aria-expanded={details} onClick={() => setDetails(!details)}>
            {t('mail.reader.toWho', { names: people([...(email.to ?? []), ...(email.cc ?? [])], me) || t('mail.list.noRecipients') })}
            <Icon name={details ? 'chevron-up' : 'chevron-down'} size={14} />
          </button>
          {list && listName(list) ? <span class="mail-card-list">{t('mail.reader.viaList', { list: listName(list) ?? '' })}</span> : null}
        </div>
        <div class="mail-card-tools">
          {priority === 'high' ? <Icon name="alert-circle" size={16} label={t('mail.state.highPriority')} class="text-warning" /> : null}
          {at ? (
            <Tooltip label={fullTime(at)}>
              <time class="mail-card-time" dateTime={email.receivedAt}>
                {shortTime(at, Date.now())}
              </time>
            </Tooltip>
          ) : null}
          <IconButton icon="star" label={starred ? t('mail.action.unstar') : t('mail.action.star')} pressed={starred} class={cx(starred && 'mail-star-on')} onClick={() => run('mail.toggleStar')} />
          {draft ? (
            <Button size="sm" variant="soft" icon="pencil" onClick={() => compose(route, 'draft', account, email.id)}>
              {t('mail.reader.editDraft')}
            </Button>
          ) : (
            <IconButton icon="reply" label={t('mail.action.reply')} onClick={() => compose(route, 'reply', account, email.id)} />
          )}
          <MenuButton icon="more-vertical" label={t('mail.reader.messageMenu')} entries={more} />
        </div>
      </header>
      {details ? <DetailsTable email={email} me={me} /> : null}
      {userTags.length ? (
        <div class="mail-card-tags">
          {userTags.map((keyword) => {
            const tag = tags.get(keyword);
            return (
              <span key={keyword} class={cx('mail-tag', toneClass(tag?.color ?? colorFor(keyword)))}>
                {tag?.name ?? keyword.replace(/^\$/, '')}
              </span>
            );
          })}
        </div>
      ) : null}
      {junk ? (
        <div class="mail-banner mail-banner-warning" role="status">
          <Icon name="shield-alert" size={16} />
          <span class="mail-banner-text">{t('mail.banner.junk')}</span>
          <Button size="xs" variant="soft" onClick={() => run('mail.notSpam')}>
            {t('mail.action.notSpam')}
          </Button>
        </div>
      ) : null}
      {forged ? (
        <div class="mail-banner mail-banner-error" role="alert">
          <Icon name="triangle-alert" size={16} />
          <span class="mail-banner-text">{t('mail.banner.forged', { address: from?.email ?? '' })}</span>
        </div>
      ) : null}
      {receipt && !has(email.keywords, KEYWORD.mdnSent) && getSetting<string>('mail.receipts') !== 'never' ? (
        <div class="mail-banner mail-banner-info" role="status">
          <Icon name="mail-check" size={16} />
          <span class="mail-banner-text">{t('mail.banner.receipt', { name: addressLabel(receipt) })}</span>
          <Button size="xs" variant="ghost" onClick={() => applyUpdates(account, new Map([[email.id, { [`keywords/${KEYWORD.mdnSent}`]: true }]]), t('mail.banner.receiptIgnored'))}>
            {t('mail.banner.receiptIgnore')}
          </Button>
        </div>
      ) : null}
      <MessageBody
        account={account}
        emailId={email.id}
        sender={from?.email}
        title={t('mail.reader.messageFrom', { name: addressLabel(from) })}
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

export function Reader({ route, account, emailId, sets, me, onClose }: Readonly<ReaderProps>) {
  const size = useBreakpoint();
  const where = whereOf(account, 'Email');
  const { record: email, status, error } = useRecord<Email>(where, emailId, DETAIL_PROPS);
  const conversations = getSetting<boolean>('mail.conversations');
  const { record: thread } = useRecord<Thread>(conversations && email?.threadId ? whereOf(account, 'Thread') : null, email?.threadId ?? null, ['emailIds']);
  const memberIds = conversations && thread?.emailIds?.length ? thread.emailIds : [emailId];
  useWatch(where, memberIds, DETAIL_PROPS);
  const engine = getEngine();
  const set = sets.get(account);
  const trash = set?.byRole.get('trash')?.id;
  const junkBox = set?.byRole.get('junk')?.id;
  const viewing = mailView.value;
  const inTrash = !!viewing?.folder && viewing.folder === trash;
  const all = memberIds.map((id) => engine.record<Email>(where, id).value).filter((item): item is Email => !!item);
  // Deleted (and junk) messages stay out of a conversation unless you're looking in Trash (or Junk).
  const hiddenCount = all.filter((item) => !inTrash && trash && has(item.mailboxIds, trash) && Object.keys(item.mailboxIds ?? {}).length === 1).length;
  const [showHidden, setShowHidden] = useState(false);
  const members = all.filter((item) => showHidden || inTrash || !(trash && has(item.mailboxIds, trash) && Object.keys(item.mailboxIds ?? {}).length === 1) || item.id === emailId);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [middleOpen, setMiddleOpen] = useState(false);
  const opened = useRef<string | null>(null);

  // Which messages start open: the one asked for, unread ones, the newest.
  useEffect(() => {
    if (!members.length || opened.current === `${account}\n${email?.threadId ?? emailId}`) return;
    opened.current = `${account}\n${email?.threadId ?? emailId}`;
    const open = new Set<string>([emailId]);
    for (const item of members) if (!has(item.keywords, KEYWORD.seen) || has(item.keywords, KEYWORD.draft)) open.add(item.id);
    const last = members.at(-1);
    if (last) open.add(last.id);
    setExpanded(open);
    setMiddleOpen(false);
    setShowHidden(false);
  }, [members.length, emailId, email?.threadId]);

  // Mark read per the setting: right away, after a few seconds, or never.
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

  useEffect(() => () => stopReading(), [emailId]);

  if (status === 'error' && !email) return <ErrorState title={t('mail.reader.failed')} body={error?.message} onRetry={() => go(route, {}, { replace: true })} />;
  if (email === null) return <EmptyState icon="mail-x" title={t('mail.reader.gone')} body={t('mail.reader.goneHint')} action={<Button onClick={onClose}>{t('mail.reader.back')}</Button>} />;
  if (!email) return <div class="mail-reader"><Skeleton lines={8} avatar /></div>;

  const subject = (email.subject ?? '').trim() || t('mail.list.noSubject');
  const folders = Object.keys(email.mailboxIds ?? {})
    .map((id) => set?.byId.get(id))
    .filter((box) => box && box.role !== 'inbox')
    .map((box) => mailboxName(box));
  const listed = viewing?.listed ?? [];
  const here = listed.indexOf(rowKey(account, emailId));
  const prev = here > 0 ? listed[here - 1] : undefined;
  const next = here >= 0 ? listed[here + 1] : undefined;
  const openKey = (key: string | undefined) => {
    if (!key) return;
    const at = key.indexOf('\n');
    const keyAccount = key.slice(0, at);
    go(route, { email: key.slice(at + 1), emailAccount: keyAccount !== (viewing?.account ?? account) ? keyAccount : null });
  };
  const toolbarIds = ['mail.archive', 'mail.delete', 'mail.spam', 'mail.move', 'mail.tag', 'mail.snooze', 'mail.toggleRead'];
  const ctx = { ...actionContext.value, selection: refsFor([rowKey(account, emailId)]) };
  const toolbar = toolbarIds.flatMap((id) => {
    const def = getAction(id);
    if (!def) return [];
    try {
      if (!def.when(ctx)) return [];
    } catch {
      return [];
    }
    return [def];
  });
  const junkMember = junkBox ? members.some((item) => has(item.mailboxIds, junkBox)) : false;

  // Fold a long run of read messages in the middle into "N more".
  const foldable = members.length > 4 && !middleOpen;
  const firstOpen = members.findIndex((item) => expanded.has(item.id));
  const middle = foldable ? members.slice(1, Math.max(1, (firstOpen > 1 ? firstOpen : members.length - 1))).filter((item) => !expanded.has(item.id)) : [];

  return (
    <div class="mail-reader" data-full={route.reader === 'full' ? '' : undefined}>
      <div class="mail-reader-bar" role="toolbar" aria-label={t('mail.reader.toolbar')}>
        <IconButton icon={size === 'phone' ? 'arrow-left' : 'x'} label={t('mail.reader.back')} shortcut="U" onClick={onClose} />
        {toolbar.map((def) => (
          <IconButton key={def.id} icon={def.icon ?? 'circle'} label={t(def.label)} onClick={() => void runAction(def, ctx)} />
        ))}
        <span class="flex-1" />
        <IconButton icon="chevron-up" label={t('mail.reader.newer')} shortcut="K" disabled={!prev} onClick={() => openKey(prev)} />
        <IconButton icon="chevron-down" label={t('mail.reader.older')} shortcut="J" disabled={!next} onClick={() => openKey(next)} />
        {size !== 'phone' ? (
          <IconButton
            icon={route.reader === 'full' ? 'minimize-2' : 'maximize-2'}
            label={route.reader === 'full' ? t('mail.reader.split') : t('mail.reader.full')}
            onClick={() => go(route, { reader: route.reader === 'full' ? null : 'full' })}
          />
        ) : null}
      </div>
      <div class="mail-reader-scroll">
        <header class="mail-reader-head">
          <h2 class="mail-reader-subject">{subject}</h2>
          <div class="mail-reader-meta">
            {folders.map((name) => (
              <span key={name} class="mail-folder-chip">
                {name}
              </span>
            ))}
            {members.length > 1 ? <span class="mail-reader-count">{t('mail.list.messages', { count: members.length })}</span> : null}
          </div>
        </header>
        {junkMember && members.length > 1 ? <p class="mail-reader-note">{t('mail.reader.someJunk')}</p> : null}
        <div class="mail-reader-cards">
          {members.map((item, index) => {
            if (middle.length > 1 && middle[0]?.id === item.id) {
              return (
                <button key="more" type="button" class="mail-more-pill" onClick={() => setMiddleOpen(true)}>
                  {t('mail.reader.more', { count: middle.length })}
                </button>
              );
            }
            if (middle.length > 1 && middle.some((one) => one.id === item.id)) return null;
            return (
              <MessageCard
                key={item.id}
                route={route}
                account={account}
                email={item}
                expanded={expanded.has(item.id)}
                onToggle={() =>
                  setExpanded((old) => {
                    const nextSet = new Set(old);
                    if (nextSet.has(item.id)) nextSet.delete(item.id);
                    else nextSet.add(item.id);
                    return nextSet;
                  })
                }
                me={me}
                set={set}
                focus={item.id === emailId && index > 0}
              />
            );
          })}
        </div>
        {hiddenCount > 0 && !showHidden ? (
          <button type="button" class="mail-more-pill" onClick={() => setShowHidden(true)}>
            {t('mail.reader.deletedHidden', { count: hiddenCount })}
          </button>
        ) : null}
        <div class="mail-reader-reply">
          <Button variant="secondary" icon="reply" onClick={() => compose(route, 'reply', account, members.at(-1)?.id ?? emailId)}>
            {t('mail.action.reply')}
          </Button>
          <Button variant="secondary" icon="reply-all" onClick={() => compose(route, 'replyAll', account, members.at(-1)?.id ?? emailId)}>
            {t('mail.action.replyAll')}
          </Button>
          <Button variant="secondary" icon="forward" onClick={() => compose(route, 'forward', account, members.at(-1)?.id ?? emailId)}>
            {t('mail.action.forward')}
          </Button>
        </div>
      </div>
    </div>
  );
}
