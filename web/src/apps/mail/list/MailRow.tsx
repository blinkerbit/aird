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
import { t } from '@shell';
import type { Density, HoverStyle, ListAction, RowShape } from '../settings/defs';
import { has, KEYWORD, SYSTEM_KEYWORDS, whereOf, type Email, type EmailAddress, type Thread } from '../data/types';
import { formatSize } from '../reader/attachments-data';
import { findCode } from './model';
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
  /** Show which folder each message is in (search results, views across folders). */
  readonly showFolders: boolean;
  readonly folderName: (account: string, id: string) => string | null;
  readonly currentFolder: string | null;
  readonly hoverActions: readonly ListAction[];
  /** Hover actions as a strip over the row's end, or a small floating bar. */
  readonly hoverStyle: HoverStyle;
  readonly now: number;
  readonly run: (command: RowCommand, item: GridRowItem, event?: Event) => void;
}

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

function userTags(email: Email, tags: ReadonlyMap<string, TagRef>): TagRef[] {
  return Object.keys(email.keywords ?? {})
    .filter((keyword) => email.keywords?.[keyword] && !SYSTEM_KEYWORDS.has(keyword.toLowerCase()))
    .map((keyword) => tags.get(keyword) ?? { id: keyword, name: keyword.replace(/^\$/, ''), color: colorFor(keyword), jmapKeyword: keyword });
}

function TagDots({ list }: Readonly<{ list: readonly TagRef[] }>) {
  if (!list.length) return null;
  return (
    <span class="mail-row-tags">
      {list.slice(0, 3).map((tag) => (
        <span key={tag.id} class={cx('mail-tag', toneClass(tag.color))}>
          {tag.name}
        </span>
      ))}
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

function Indicators({ email, conversation }: Readonly<{ email: Email; conversation: readonly (Email | null | undefined)[] }>) {
  const any = (key: string) => conversation.some((member) => has(member?.keywords, key)) || has(email.keywords, key);
  const icons: { name: string; label: string }[] = [];
  if (any(KEYWORD.pinned)) icons.push({ name: 'pin', label: t('mail.state.pinned') });
  if (any(KEYWORD.important)) icons.push({ name: 'chevrons-right', label: t('mail.state.important') });
  if (any(KEYWORD.followUp)) icons.push({ name: 'bell-ring', label: t('mail.state.followUp') });
  if (any(KEYWORD.muted)) icons.push({ name: 'bell-off', label: t('mail.state.muted') });
  if (has(email.keywords, KEYWORD.answered)) icons.push({ name: 'reply', label: t('mail.state.answered') });
  else if (has(email.keywords, KEYWORD.forwarded)) icons.push({ name: 'forward', label: t('mail.state.forwarded') });
  if (email.hasAttachment) icons.push({ name: 'paperclip', label: t('mail.state.attachment') });
  if (!icons.length) return null;
  return (
    <span class="mail-row-icons">
      {icons.map((icon) => (
        <Icon key={icon.name} name={icon.name} size={14} label={icon.label} />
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
    >
      <Icon name="copy" size={12} />
      <span>{code}</span>
    </button>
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
interface RowModel {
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
  /** State for screen readers: unread, starred, draft, how many messages. */
  readonly spoken: string;
}

const isUnread = (email: Email) => !has(email.keywords, KEYWORD.seen) && !has(email.keywords, KEYWORD.draft);

function otherFolders(email: Email, item: GridRowItem, env: RowEnv): string[] {
  if (!env.showFolders) return [];
  return Object.keys(email.mailboxIds ?? {})
    .filter((id) => id !== env.currentFolder)
    .map((id) => env.folderName(item.account, id))
    .filter((name): name is string => !!name);
}

function spokenState(unread: boolean, starred: boolean, draft: boolean, count: number): string {
  const parts = [unread && t('mail.state.unread'), starred && t('mail.state.starred'), draft && t('mail.state.draft'), count > 0 && t('mail.list.messages', { count })];
  return parts.filter(Boolean).join(', ');
}

function rowModel(email: Email, members: readonly Member[], item: GridRowItem, env: RowEnv): RowModel {
  const draft = has(email.keywords, KEYWORD.draft);
  const several = members.length > 0;
  const unread = several ? members.some((member) => !!member && isUnread(member)) : isUnread(email);
  const starred = several ? members.some((member) => has(member?.keywords, KEYWORD.flagged)) : has(email.keywords, KEYWORD.flagged);
  const at = email.receivedAt ? Date.parse(email.receivedAt) : null;
  const tags = userTags(email, env.tags);
  const first = tags[0];
  const count = members.length;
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
    spoken: spokenState(unread, starred, draft, count),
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
    >
      {model.count}
    </button>
  );
}

function FolderChips({ names }: Readonly<{ names: readonly string[] }>) {
  return (
    <>
      {names.map((name) => (
        <span key={name} class="mail-folder-chip">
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
        <Indicators email={email} conversation={model.members} />
        {model.code ? <CodeChip code={model.code} env={env} item={item} /> : null}
        <span class="mail-subject">{model.subject}</span>
        {env.preview && email.preview ? <span class="mail-preview"> — {email.preview}</span> : null}
      </span>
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

function RowAvatar({ model, env }: Readonly<{ model: RowModel; env: RowEnv }>) {
  const person = model.showTo ? model.email.to?.[0] : model.email.from?.[0];
  return (
    <span class="mail-row-avatar" aria-hidden="true">
      <Avatar person={{ name: addressLabel(person), email: person?.email ?? undefined }} size={env.density === 'comfortable' ? 40 : 32} />
    </span>
  );
}

/** Two or three lines: who and when, the subject, a preview. */
function StackedRow({ model, item, state, env }: ShapeProps) {
  const { email } = model;
  const avatars = env.density !== 'nopics' && env.density !== 'xcompact';
  const preview = env.preview && env.density !== 'xcompact';
  return (
    <div class={bodyClass('mail-row-stacked', model)} data-density={env.density}>
      {model.spoken ? <span class="sr-only">{model.spoken}</span> : null}
      <span class="mail-row-lead">
        <RowCheck checked={state.selected} onToggle={state.toggle} />
      </span>
      {avatars ? <RowAvatar model={model} env={env} /> : null}
      <span class="mail-row-text">
        <span class="mail-row-top">
          <span class="mail-who">
            {model.unread ? <span class="mail-dot" aria-hidden="true" /> : null}
            {model.draft ? <span class="mail-draft">{t('mail.state.draft')}</span> : null}
            <Who model={model} env={env} />
            <CountBadge model={model} item={item} env={env} />
          </span>
          <Indicators email={email} conversation={model.members} />
          <span class="mail-row-end">
            <RowTime model={model} env={env} />
            <HoverActions env={env} item={item} unread={model.unread} />
          </span>
        </span>
        <span class="mail-row-mid">
          {model.code ? <CodeChip code={model.code} env={env} item={item} /> : null}
          <span class="mail-subject">{model.subject}</span>
          <Star on={model.starred} env={env} item={item} />
        </span>
        {preview ? (
          <span class="mail-row-bottom">
            <span class="mail-preview">{email.preview ?? ''}</span>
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
