// One row of the message list: who, subject, preview, tags, time and the
// row's quick buttons. Reads its own message (and conversation) from the
// engine, so only rows whose data changed re-render.
import { getEngine, useRow } from '@engine';
import { RowCheck } from '@kit/list';
import { Icon } from '@kit/icons';
import { Avatar } from '@kit/avatar';
import { cx } from '@kit/cx';
import { colorFor, toneClass } from '@kit/tokens';
import type { TagRef } from '@contracts/wire.generated';
import { formatInstant, localTimeZone, todayIn, zonedParts, compareDates } from '@lib/time';
import { getSetting, t } from '@shell';
import { fileIcon, formatSize } from '@lib/files';
import type { Density, HoverStyle, ListAction, RowShape } from '../settings/defs';
import { autoKeyOf, has, KEYWORD, mentionsMe, SYSTEM_KEYWORDS, whereOf, type Email, type EmailAddress, type EmailBodyPart, type Thread } from '../data/types';
import { attachmentChips, highPriority, senderFailed } from './extras';
import { SnippetText } from '../query/snippets';
import { EncryptedPreview } from '../e2ee/rows';
import { showsPaperclip, withoutPgpParts } from '../e2ee/chips';
import { findCode } from './model';
import { photoFor } from './people';
import type { GridRowItem, GridRowState } from './MailGrid';

export type RowCommand = ListAction | 'star' | 'pin' | 'unread' | 'copyCode' | 'expand';

export interface RowEnv {
  readonly conversations: boolean;
  /** The folder's role: sent, drafts and scheduled show who it went to. */
  readonly role: string | null;
  readonly density: Density;
  readonly shape: RowShape;
  readonly preview: boolean;
  readonly tagTint: boolean;
  readonly tags: ReadonlyMap<string, TagRef>;
  /** My own addresses, lower case ("me" in conversations). */
  readonly me: ReadonlySet<string>;
  /** My own picture, for mail I sent. */
  readonly myPicture?: string;
  /** Show which folder each message is in (search results, views across folders). */
  readonly showFolders: boolean;
  readonly folderName: (account: string, id: string) => string | null;
  readonly currentFolder: string | null;
  readonly hoverActions: readonly ListAction[];
  /** Hover actions as a strip over the row's end, or a small floating bar. */
  readonly hoverStyle: HoverStyle;
  readonly now: number;
  /** Messages waiting to be sent later ("account\nid"). */
  readonly scheduled?: ReadonlySet<string>;
  readonly run: (command: RowCommand, item: GridRowItem, event?: Event) => void;
  /** Open an attachment from its chip (a preview, or a download). */
  readonly openFile?: (account: string, part: EmailBodyPart) => void;
}

/** Row heights in px; mail.css ("Rows") and MailGrid.tsx (HEADER_HEIGHT, MEMBER_HEIGHT) must agree. */
const HEIGHTS: Readonly<Record<RowShape, Readonly<Record<Density, number>>>> = {
  stacked: { xcompact: 52, compact: 60, regular: 76, nopics: 72, comfortable: 92 },
  oneline: { xcompact: 28, compact: 32, regular: 40, nopics: 40, comfortable: 48 },
  columns: { xcompact: 28, compact: 32, regular: 40, nopics: 40, comfortable: 48 },
};

export function rowHeight(shape: RowShape, density: Density): number {
  return HEIGHTS[shape][density];
}

const HOVER_ICON: Readonly<Record<ListAction, string>> = {
  archive: 'archive',
  delete: 'trash',
  read: 'mail-open',
  star: 'star',
  spam: 'shield-alert',
  tag: 'tag',
  pin: 'pin',
  snooze: 'clock',
  move: 'folder-input',
  none: 'circle',
};

/** Attachment chips a row shows by name; the rest are "+N". */
const MAX_CHIPS = 2;

export function shortTime(at: number, now: number, timeZone = localTimeZone()): string {
  const today = todayIn(timeZone, now);
  const date = zonedParts(at, timeZone).date;
  if (compareDates(date, today) === 0) return formatInstant(at, { hour: 'numeric', minute: '2-digit' }, timeZone);
  if (date.year === today.year) return formatInstant(at, { month: 'short', day: 'numeric' }, timeZone);
  return formatInstant(at, { year: 'numeric', month: 'short', day: 'numeric' }, timeZone);
}

export function fullTime(at: number, timeZone = localTimeZone()): string {
  return formatInstant(at, { dateStyle: 'full', timeStyle: 'short' }, timeZone);
}

function firstName(address: EmailAddress): string {
  const name = (address.name ?? '').trim();
  if (!name) return (address.email ?? '').split('@')[0] ?? '';
  return name.includes(',') ? (name.split(',')[1]?.trim() ?? name) : (name.split(/\s+/)[0] ?? name);
}

export function addressLabel(address: EmailAddress | undefined): string {
  if (!address) return '';
  return (address.name ?? '').trim() || address.email || '';
}

/** "Ana, Ravi, me (4)": senders of a conversation, oldest first, unread ones marked. */
function people(members: readonly (Email | null | undefined)[], me: ReadonlySet<string>): { name: string; unread: boolean }[] {
  const seen = new Map<string, { name: string; unread: boolean }>();
  for (const member of members) {
    const from = member?.from?.[0];
    if (!from) continue;
    const email = (from.email ?? '').toLowerCase();
    const name = me.has(email) ? t('mail.list.me') : firstName(from);
    const unread = !has(member?.keywords, KEYWORD.seen) && !has(member?.keywords, KEYWORD.draft);
    const known = seen.get(email);
    if (known) known.unread ||= unread;
    else seen.set(email, { name, unread });
  }
  return [...seen.values()];
}

function recipients(email: Email): string {
  const list = [...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])];
  if (!list.length) return t('mail.list.noRecipients');
  return t('mail.list.toWho', { names: list.slice(0, 3).map(firstName).join(', ') + (list.length > 3 ? ` +${list.length - 3}` : '') });
}

/** An automatic tag as a chip: "✦ Newsletter". */
export function autoTagRef(keyword: string): TagRef | null {
  const key = autoKeyOf(keyword);
  if (!key) return null;
  const name = t(`tags.auto.name.${key}`);
  return { id: keyword, name: `✦ ${name}`, color: 'neutral', jmapKeyword: keyword };
}

/** The tags a message shows: yours, then the automatic ones (unless they're hidden). */
export function userTags(email: Pick<Email, 'keywords'>, tags: ReadonlyMap<string, TagRef>, hideAuto: boolean = getSetting<boolean>('tags.auto.hide') === true): TagRef[] {
  const own: TagRef[] = [];
  const auto: TagRef[] = [];
  for (const keyword of Object.keys(email.keywords ?? {})) {
    if (!email.keywords?.[keyword] || SYSTEM_KEYWORDS.has(keyword.toLowerCase())) continue;
    const automatic = autoTagRef(keyword);
    if (automatic) {
      if (!hideAuto) auto.push(automatic);
      continue;
    }
    own.push(tags.get(keyword) ?? { id: keyword, name: keyword.replace(/^\$/, ''), color: colorFor(keyword), jmapKeyword: keyword });
  }
  return [...own, ...auto];
}

function TagDots({ list }: Readonly<{ list: readonly TagRef[] }>) {
  if (!list.length) return null;
  return (
    <span class="mail-row-tags">
      {list.slice(0, 3).map((tag) => {
        const automatic = autoKeyOf(tag.jmapKeyword ?? tag.id) !== null;
        return (
          <span key={tag.id} class={cx('mail-tag', automatic ? 'mail-tag-auto' : toneClass(tag.color))} title={automatic ? t('tags.auto.chipTitle') : undefined}>
            {tag.name}
          </span>
        );
      })}
      {list.length > 3 ? <span class="mail-tag mail-tag-more">+{list.length - 3}</span> : null}
    </span>
  );
}

function hoverLabel(action: ListAction, unread: boolean): string {
  if (action !== 'read') return t(`mail.action.${action}`);
  return t(unread ? 'mail.action.markRead' : 'mail.action.markUnread');
}

function HoverActions({ env, item, unread }: Readonly<{ env: RowEnv; item: GridRowItem; unread: boolean }>) {
  const actions = env.hoverActions.filter((action) => action !== 'none');
  if (!actions.length) return null;
  return (
    // Pointer shortcuts only: the toolbar, the row's menu and the keyboard offer the same.
    <span class={cx('mail-row-hover', env.hoverStyle === 'floating' && 'mail-row-hover-floating')} aria-hidden="true">
      {actions.map((action) => {
        const label = hoverLabel(action, unread);
        return (
          <button
            key={action}
            type="button"
            tabIndex={-1}
            class="mail-row-hover-btn"
            title={label}
            onClick={(event) => {
              event.stopPropagation();
              env.run(action, item, event);
            }}
            onDblClick={(event) => event.stopPropagation()}
          >
            <Icon name={action === 'read' && !unread ? 'mail' : HOVER_ICON[action]} size={16} />
          </button>
        );
      })}
    </span>
  );
}

interface IndicatorFacts {
  readonly email: Email;
  readonly conversation: readonly (Email | null | undefined)[];
  /** Waiting to be sent later. */
  readonly scheduled: boolean;
  /** The sender check failed (one-line rows have no picture to put the shield on). */
  readonly shield: boolean;
  /** It @mentions me. */
  readonly mention?: boolean;
}

function Indicators({ email, conversation, scheduled, shield, mention = false }: Readonly<IndicatorFacts>) {
  const any = (key: string) => conversation.some((member) => has(member?.keywords, key)) || has(email.keywords, key);
  const icons: { name: string; label: string; tone?: string }[] = [];
  if (shield) icons.push({ name: 'shield-alert', label: t('mail.state.senderUnverified'), tone: 'mail-row-icon-error' });
  if (scheduled) icons.push({ name: 'calendar-clock', label: t('mail.state.scheduled') });
  if (any(KEYWORD.wasSnoozed) && !any('$snoozed')) icons.push({ name: 'alarm-clock', label: t('mail.state.backFromSnooze') });
  if (any(KEYWORD.pinned)) icons.push({ name: 'pin', label: t('mail.state.pinned') });
  if (highPriority(email)) icons.push({ name: 'alert-circle', label: t('mail.state.highPriority'), tone: 'mail-row-icon-error' });
  if (any(KEYWORD.important)) icons.push({ name: 'chevrons-right', label: t('mail.state.important'), tone: 'mail-row-icon-warning' });
  if (any(KEYWORD.followUp)) icons.push({ name: 'bell-ring', label: t('mail.state.followUp') });
  if (any(KEYWORD.muted)) icons.push({ name: 'bell-off', label: t('mail.state.muted') });
  if (has(email.keywords, KEYWORD.answered)) icons.push({ name: 'reply', label: t('mail.state.answered') });
  else if (has(email.keywords, KEYWORD.forwarded)) icons.push({ name: 'forward', label: t('mail.state.forwarded') });
  if (showsPaperclip(email)) icons.push({ name: 'paperclip', label: t('mail.state.attachment') });
  if (!icons.length && !mention) return null;
  return (
    <span class="mail-row-icons">
      {mention ? (
        <span class="mail-mention-mark" title={t('mail.list.mentionMark')}>
          <span aria-hidden="true">@</span>
          <span class="sr-only">{t('mail.list.mentionMark')}</span>
        </span>
      ) : null}
      {icons.map((icon) => (
        <span key={icon.name} class={cx('mail-row-icon', icon.tone)} title={icon.label}>
          <Icon name={icon.name} size={14} label={icon.label} />
        </span>
      ))}
    </span>
  );
}

function Star({ on, env, item }: Readonly<{ on: boolean; env: RowEnv; item: GridRowItem }>) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      class={cx('mail-star', on && 'mail-star-on')}
      title={on ? t('mail.action.unstar') : t('mail.action.star')}
      onClick={(event) => {
        event.stopPropagation();
        env.run('star', item, event);
      }}
      onDblClick={(event) => event.stopPropagation()}
    >
      <Icon name="star" size={16} />
    </button>
  );
}

function CodeChip({ code, env, item }: Readonly<{ code: string; env: RowEnv; item: GridRowItem }>) {
  return (
    <button
      type="button"
      tabIndex={-1}
      class="mail-code"
      title={t('mail.list.copyCode', { code })}
      onClick={(event) => {
        event.stopPropagation();
        env.run('copyCode', item, event);
      }}
      onDblClick={(event) => event.stopPropagation()}
    >
      <Icon name="copy" size={12} />
      <span>{code}</span>
    </button>
  );
}

/** The files attached, by name: a press previews one (or downloads what can't be previewed). */
function FileChips({ files, env, item }: Readonly<{ files: readonly EmailBodyPart[]; env: RowEnv; item: GridRowItem }>) {
  const open = env.openFile;
  if (!files.length || !open) return null;
  return (
    // Pointer shortcuts: the reader lists the same files for the keyboard.
    <span class="mail-row-files" aria-hidden="true">
      {files.slice(0, MAX_CHIPS).map((part, index) => {
        const name = part.name || t('mail.list.unnamedFile');
        return (
          <button
            key={part.blobId ?? index}
            type="button"
            tabIndex={-1}
            class="mail-file-chip"
            title={t('mail.list.openFile', { name, size: formatSize(part.size ?? 0) })}
            onClick={(event) => {
              event.stopPropagation();
              open(item.account, part);
            }}
            onDblClick={(event) => event.stopPropagation()}
          >
            <Icon name={fileIcon(part.type ?? '', name)} size={12} />
            <span class="truncate">{name}</span>
          </button>
        );
      })}
      {files.length > MAX_CHIPS ? <span class="mail-file-more">+{files.length - MAX_CHIPS}</span> : null}
    </span>
  );
}

export function SkeletonRow() {
  return (
    <div class="mail-row-body mail-row-loading" aria-busy="true">
      <span class="mail-hole-bar w-1/3" />
      <span class="mail-hole-bar w-3/4" />
    </div>
  );
}

type Member = Email | null | undefined;

/** What a row shows, worked out once for both row shapes. */
export interface RowModel {
  readonly email: Email;
  readonly members: readonly Member[];
  readonly draft: boolean;
  readonly unread: boolean;
  readonly starred: boolean;
  /** Sent, drafts and scheduled show who it went to instead of who sent it. */
  readonly showTo: boolean;
  readonly at: number | null;
  readonly tags: TagRef[];
  readonly code: string | null;
  readonly subject: string;
  readonly folders: string[];
  /** Messages in the conversation (0 for a lone message). */
  readonly count: number;
  readonly tint: string | null;
  readonly scheduled: boolean;
  /** The sender check failed. */
  readonly forged: boolean;
  /** It @mentions me (the X-Aird-Mentions header, or the server's mark). */
  readonly mention: boolean;
  readonly files: readonly EmailBodyPart[];
  /** State for screen readers: unread, starred, draft, how many messages. */
  readonly spoken: string;
}

const isUnread = (email: Email) => !has(email.keywords, KEYWORD.seen) && !has(email.keywords, KEYWORD.draft);

function otherFolders(email: Email, item: GridRowItem, env: RowEnv): string[] {
  if (!env.showFolders) return [];
  return Object.keys(email.mailboxIds ?? {})
    .filter((id) => id !== env.currentFolder && has(email.mailboxIds, id))
    .map((id) => env.folderName(item.account, id))
    .filter((name): name is string => !!name);
}

function spokenState(model: Pick<RowModel, 'unread' | 'starred' | 'draft' | 'count' | 'forged'>): string {
  const parts = [
    model.unread && t('mail.state.unread'),
    model.starred && t('mail.state.starred'),
    model.draft && t('mail.state.draft'),
    model.forged && t('mail.state.senderUnverified'),
    model.count > 0 && t('mail.list.messages', { count: model.count }),
  ];
  return parts.filter(Boolean).join(', ');
}

export function rowModel(email: Email, members: readonly Member[], item: GridRowItem, env: RowEnv): RowModel {
  const several = members.length > 0;
  // A reply being written in the conversation shows as "Draft" on its row.
  const draft = has(email.keywords, KEYWORD.draft) || members.some((member) => has(member?.keywords, KEYWORD.draft));
  const unread = several ? members.some((member) => !!member && isUnread(member)) : isUnread(email);
  const starred = several ? members.some((member) => has(member?.keywords, KEYWORD.flagged)) : has(email.keywords, KEYWORD.flagged);
  const at = email.receivedAt ? Date.parse(email.receivedAt) : null;
  const tags = userTags(email, env.tags);
  // Automatic tags never tint a row.
  const first = tags.find((tag) => autoKeyOf(tag.jmapKeyword ?? tag.id) === null);
  const count = members.length;
  const forged = senderFailed(email);
  return {
    email,
    members,
    draft,
    unread,
    starred,
    showTo: env.role === 'sent' || env.role === 'drafts' || env.role === 'scheduled',
    at,
    tags,
    code: findCode(email.subject ?? '', email.preview ?? '', at, env.now),
    subject: (email.subject ?? '').trim() || t('mail.list.noSubject'),
    folders: otherFolders(email, item, env),
    count,
    tint: env.tagTint && first ? toneClass(first.color) : null,
    scheduled: !!env.scheduled?.has(`${item.account}\n${email.id}`),
    forged,
    mention: mentionsMe(email, env.me) || members.some((member) => !!member && mentionsMe(member, env.me)),
    files: withoutPgpParts(email, attachmentChips(email)),
    spoken: spokenState({ unread, starred, draft, count, forged }),
  };
}

/** Who: recipients in Sent and Drafts, the people in a conversation, else the sender. */
function Who({ model, env }: Readonly<{ model: RowModel; env: RowEnv }>) {
  if (model.showTo) return <span class="mail-who-text">{recipients(model.email)}</span>;
  const names = model.members.length ? people(model.members, env.me) : [];
  if (!names.length) return <span class="mail-who-text">{addressLabel(model.email.from?.[0]) || t('mail.list.unknownSender')}</span>;
  return (
    <span class="mail-who-text">
      {names.slice(0, 3).map((person, index) => (
        <span key={`${person.name}-${index}`} class={cx(person.unread && 'mail-who-unread')}>
          {index ? ', ' : ''}
          {person.name}
        </span>
      ))}
      {names.length > 3 ? ' …' : ''}
    </span>
  );
}

function RowTime({ model, env }: Readonly<{ model: RowModel; env: RowEnv }>) {
  if (!model.at) return null;
  return (
    <time class="mail-row-time" dateTime={model.email.receivedAt} title={fullTime(model.at)}>
      {shortTime(model.at, env.now)}
    </time>
  );
}

/** How many messages; a click opens or closes the conversation in the list. */
function CountBadge({ model, item, env }: Readonly<{ model: RowModel; item: GridRowItem; env: RowEnv }>) {
  if (!model.count) return null;
  const open = item.kind === 'row' && item.expanded;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      class={cx('mail-count', open && 'mail-count-open')}
      title={open ? t('mail.list.collapse') : t('mail.list.expand')}
      onClick={(event) => {
        event.stopPropagation();
        env.run('expand', item, event);
      }}
      onDblClick={(event) => event.stopPropagation()}
    >
      {model.count}
    </button>
  );
}

function FolderChips({ names }: Readonly<{ names: readonly string[] }>) {
  return (
    <>
      {names.map((name) => (
        <span key={name} class="mail-folder-chip" title={t('mail.list.inFolder', { folder: name })}>
          {name}
        </span>
      ))}
    </>
  );
}

interface ShapeProps {
  readonly model: RowModel;
  readonly item: GridRowItem;
  readonly state: GridRowState;
  readonly env: RowEnv;
}

const bodyClass = (shape: string, model: RowModel) => cx('mail-row-body', shape, model.unread && 'mail-unread', model.tint && `mail-tint ${model.tint}`);

/** Files show from the regular density up (there is no room in the smaller ones). */
const roomForFiles = (density: Density) => density !== 'xcompact' && density !== 'compact';

/** One line (and the columns shape, and conversation members under an open row). */
function LineRow({ model, item, state, env }: ShapeProps) {
  const { email } = model;
  return (
    <div class={bodyClass('mail-row-line', model)} data-density={env.density} data-shape={env.shape}>
      {model.spoken ? <span class="sr-only">{model.spoken}</span> : null}
      {item.kind === 'member' ? (
        <span class="mail-member-line" aria-hidden="true" />
      ) : (
        <span class="mail-row-lead">
          <RowCheck checked={state.selected} onToggle={state.toggle} />
          <Star on={model.starred} env={env} item={item} />
        </span>
      )}
      <span class="mail-who">
        {model.draft ? <span class="mail-draft">{t('mail.state.draft')}</span> : null}
        <Who model={model} env={env} />
        <CountBadge model={model} item={item} env={env} />
      </span>
      <span class="mail-line-main">
        <Indicators email={email} conversation={model.members} scheduled={model.scheduled} shield={model.forged} mention={model.mention} />
        {model.code ? <CodeChip code={model.code} env={env} item={item} /> : null}
        <span class="mail-subject"><SnippetText account={item.account} id={item.id} part="subject" text={model.subject} /></span>
        {env.preview && email.preview ? <span class="mail-preview"> — <SnippetText account={item.account} id={item.id} part="preview" text={email.preview} /></span> : null}
        {env.preview && !email.preview ? <EncryptedPreview account={item.account} email={email} dash /> : null}
      </span>
      {roomForFiles(env.density) && env.shape !== 'columns' ? <FileChips files={model.files} env={env} item={item} /> : null}
      <FolderChips names={model.folders} />
      <TagDots list={model.tags} />
      {env.shape === 'columns' ? <span class="mail-size">{formatSize(email.size ?? 0)}</span> : null}
      <span class="mail-row-end">
        <RowTime model={model} env={env} />
        <HoverActions env={env} item={item} unread={model.unread} />
      </span>
    </div>
  );
}

/** Who sent it (or who it went to): a contact's photo, mine for mail I sent, else initials. */
function pictureOf(model: RowModel, env: RowEnv): { name: string; email?: string; avatarUrl?: string } {
  const person = model.showTo ? model.email.to?.[0] : model.email.from?.[0];
  const address = person?.email?.toLowerCase();
  const avatarUrl = (address && env.me.has(address) ? env.myPicture : undefined) ?? photoFor(address);
  return { name: addressLabel(person), ...(person?.email ? { email: person.email } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

/**
 * The picture doubles as the tick box: a press ticks the row (Shift ticks a
 * range), hovering shows the box, and a ticked row shows a tick instead of the
 * picture. A shield on it says the sender check failed.
 */
function PictureCheck({ model, state, env }: Readonly<{ model: RowModel; state: GridRowState; env: RowEnv }>) {
  return (
    <span
      class={cx('mail-row-avatar mail-pick', state.selected && 'mail-pick-on')}
      aria-hidden="true"
      title={state.selected ? t('mail.list.untick') : t('mail.list.tick')}
      onClick={(event) => {
        event.stopPropagation();
        state.toggle(event);
      }}
      onDblClick={(event) => event.stopPropagation()}
    >
      <Avatar person={pictureOf(model, env)} size={env.density === 'comfortable' ? 40 : 32} label="" />
      <span class="mail-pick-check">
        <Icon name="check" size={16} strokeWidth={3} />
      </span>
      {model.forged ? (
        <span class="mail-pick-shield">
          <Icon name="shield-alert" size={12} />
        </span>
      ) : null}
    </span>
  );
}

/** Two or three lines: who and when, the subject, a preview. */
function StackedRow({ model, item, state, env }: ShapeProps) {
  const { email } = model;
  const pictures = env.density !== 'nopics' && env.density !== 'xcompact';
  const preview = env.preview && env.density !== 'xcompact';
  return (
    <div class={bodyClass('mail-row-stacked', model)} data-density={env.density}>
      {model.spoken ? <span class="sr-only">{model.spoken}</span> : null}
      {pictures ? (
        <PictureCheck model={model} state={state} env={env} />
      ) : (
        <span class="mail-row-lead">
          <RowCheck checked={state.selected} onToggle={state.toggle} />
        </span>
      )}
      <span class="mail-row-text">
        <span class="mail-row-top">
          <span class="mail-who">
            {model.unread ? <span class="mail-dot" aria-hidden="true" /> : null}
            {model.draft ? <span class="mail-draft">{t('mail.state.draft')}</span> : null}
            <Who model={model} env={env} />
            <CountBadge model={model} item={item} env={env} />
          </span>
          <Indicators email={email} conversation={model.members} scheduled={model.scheduled} shield={model.forged && !pictures} mention={model.mention} />
          <span class="mail-row-end">
            <RowTime model={model} env={env} />
            <HoverActions env={env} item={item} unread={model.unread} />
          </span>
        </span>
        <span class="mail-row-mid">
          {model.code ? <CodeChip code={model.code} env={env} item={item} /> : null}
          <span class="mail-subject"><SnippetText account={item.account} id={item.id} part="subject" text={model.subject} /></span>
          {/* Without a preview line, the folder chips sit after the subject. */}
          {preview ? null : <FolderChips names={model.folders} />}
          <Star on={model.starred} env={env} item={item} />
        </span>
        {preview ? (
          <span class="mail-row-bottom">
            <span class="mail-preview"><SnippetText account={item.account} id={item.id} part="preview" text={email.preview ?? ''} />{email.preview ? null : <EncryptedPreview account={item.account} email={email} />}</span>
            {roomForFiles(env.density) ? <FileChips files={model.files} env={env} item={item} /> : null}
            <FolderChips names={model.folders} />
            <TagDots list={model.tags} />
          </span>
        ) : (
          <TagDots list={model.tags} />
        )}
      </span>
    </div>
  );
}

export function MailRow({ item, state, env }: Readonly<{ item: GridRowItem; state: GridRowState; env: RowEnv }>) {
  const email = useRow<Email>(whereOf(item.account, 'Email'), item.id);
  const thread = useRow<Thread>(whereOf(item.account, 'Thread'), email?.threadId);
  const conversationIds = env.conversations && item.kind === 'row' ? (thread?.emailIds ?? []) : [];
  // Reading member records here re-renders the row when any of them changes.
  const engine = getEngine();
  const members = conversationIds.length > 1 ? conversationIds.map((id) => engine.record<Email>(whereOf(item.account, 'Email'), id).value) : [];
  if (!email) return <SkeletonRow />;
  const model = rowModel(email, members, item, env);
  if (env.shape !== 'stacked' || item.kind === 'member') return <LineRow model={model} item={item} state={state} env={env} />;
  return <StackedRow model={model} item={item} state={state} env={env} />;
}
