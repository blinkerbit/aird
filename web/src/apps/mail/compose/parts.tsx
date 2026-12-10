// The composer's pieces on screen: its header (minimise, full screen, pop
// out, close), From (with a +tag), the Cc/Bcc links, the format bar, the
// body, signature and quote previews, the attachment list (progress, cancel,
// rename), the @mention list and the "saved" note.
import type { Ref } from 'preact';
import { useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import { IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Popover, pointAnchor } from '@kit/popover';
import { Avatar } from '@kit/avatar';
import { TextArea } from '@kit/field';
import { cx } from '@kit/cx';
import { t } from '@shell';
import type { MailAccount } from '../data/accounts';
import type { Identity } from '../data/types';
import { formatSize, fileIcon } from '../reader/attachments-data';
import { repliersOf } from '../state/presence';
import type { ComposeTarget } from '../state/compose-route';
import { composeStyle, writing, type Signature } from './body';
import type { MailEditor, MentionQuery } from './editor';
import { colourMenu, formatButtons, formatMenu, imageMenu, tableMenu } from './menus';
import { withPlusTag } from './model';
import type { Upload } from './prepare';
import type { Suggestion } from './Recipients';

export type SaveState = 'idle' | 'saving' | 'saved' | 'failed';

const SAVED_TEXT: Readonly<Record<SaveState, MessageKey | null>> = { idle: null, saving: 'mail.compose.saving', saved: 'mail.compose.saved', failed: 'mail.compose.saveFailedShort' };

/** "Saving…", "Saved" or "Not saved", read out when it changes. */
export function SavedState({ saved }: Readonly<{ saved: SaveState }>) {
  const key = SAVED_TEXT[saved];
  return (
    <span class={cx('mail-composer-saved', saved === 'failed' && 'mail-composer-saved-failed')} aria-live="polite">
      {key ? t(key) : ''}
    </span>
  );
}

export interface HeadProps {
  readonly title: string;
  readonly saved: SaveState;
  /** Minimise (not in a window of its own). */
  readonly canMinimise: boolean;
  /** Full screen (not on a phone or in a window of its own). */
  readonly canFull: boolean;
  /** Pop out into a window (not on a phone or in a window already). */
  readonly canPopOut: boolean;
  readonly full: boolean;
  readonly onMinimise: () => unknown;
  readonly onFull: () => void;
  readonly onPopOut: () => unknown;
  readonly onClose: () => void;
}

export function ComposerHead({ title, saved, canMinimise, canFull, canPopOut, full, onMinimise, onFull, onPopOut, onClose }: Readonly<HeadProps>) {
  return (
    <header class="mail-composer-head">
      <h2 class="mail-composer-title">{title}</h2>
      <SavedState saved={saved} />
      {canMinimise ? <IconButton icon="minus" label={t('mail.window.minimise')} onClick={onMinimise} /> : null}
      {canFull ? <IconButton icon={full ? 'minimize-2' : 'maximize-2'} label={full ? t('mail.window.exitFull') : t('mail.window.full')} pressed={full} onClick={onFull} /> : null}
      {canPopOut ? <IconButton icon="picture-in-picture-2" label={t('mail.window.popOut')} onClick={onPopOut} /> : null}
      <IconButton icon="x" label={t('mail.compose.close')} onClick={onClose} />
    </header>
  );
}

/** Someone else in a shared mailbox is replying to the same message. */
export function OthersReplying({ target }: Readonly<{ target: ComposeTarget }>) {
  const others = target.emailId && target.account ? repliersOf(target.account, target.emailId) : [];
  if (!others.length) return null;
  return (
    <div class="mail-banner mail-banner-warning" role="status">
      <Icon name="users" size={16} />
      <span class="mail-banner-text">{t('mail.compose.othersReplying', { names: others.map((person) => person.user.name ?? person.user.username ?? '').join(', ') })}</span>
    </div>
  );
}

export interface FromProps {
  readonly account: string;
  readonly identityId: string | null;
  readonly tag: string | null;
  readonly accounts: readonly MailAccount[];
  readonly identities: readonly Identity[];
  /** +tags to offer: the one the message was sent to, and ones used before. */
  readonly tags: readonly string[];
  readonly onPick: (account: string, identityId: string | null) => void;
  /** null: no +tag control (a redirect keeps the address as it is). */
  readonly onTag: ((tag: string | null) => void) | null;
  /** Ask for a +tag not used before. */
  readonly onNewTag?: () => void;
}

const identityText = (identity: Identity, tag: string | null) => {
  const email = withPlusTag(identity.email ?? '', tag);
  return identity.name ? `${identity.name} <${email}>` : email;
};

/** From: this account's identities and the other accounts that can send, then a +tag. */
export function FromField({ account, identityId, tag, accounts, identities, tags, onPick, onTag, onNewTag }: FromProps) {
  const identity = identities.find((item) => item.id === identityId) ?? null;
  // A wildcard identity (*@domain) has no single address to tag.
  const taggable = !!onTag && !!identity?.email && !identity.email.startsWith('*@');
  const tagEntries: MenuEntry[] = [
    ...tags.map((item) => ({ id: `tag-${item}`, label: `+${item}`, checked: item === tag, run: () => onTag?.(item) })),
    ...(tags.length ? [{ kind: 'separator' as const }] : []),
    ...(onNewTag ? [{ id: 'new', label: t('mail.compose.newTag'), icon: 'plus', run: onNewTag }] : []),
    ...(tag ? [{ id: 'none', label: t('mail.compose.noTag'), icon: 'x', run: () => onTag?.(null) }] : []),
  ];
  return (
    <div class="mail-field-row">
      <label class="mail-recipients-label" for="mail-from">
        {t('mail.compose.from')}
      </label>
      <select
        id="mail-from"
        class="select select-sm select-ghost mail-from"
        value={`${account}|${identityId ?? ''}`}
        onChange={(event) => {
          const [nextAccount = account, nextIdentity = ''] = event.currentTarget.value.split('|');
          onPick(nextAccount, nextIdentity || null);
        }}
      >
        {accounts
          .filter((item) => item.canSubmit)
          .map((item) =>
            item.id === account ? (
              identities.map((choice) => (
                <option key={choice.id} value={`${item.id}|${choice.id}`}>
                  {identityText(choice, choice.id === identityId ? tag : null)}
                </option>
              ))
            ) : (
              <option key={item.id} value={`${item.id}|`}>
                {item.name}
              </option>
            ),
          )}
      </select>
      {taggable ? <MenuButton icon="at-sign" size="xs" variant="ghost" label={tag ? t('mail.compose.tagNamed', { tag }) : t('mail.compose.addTag')} entries={tagEntries} /> : null}
    </div>
  );
}

export function CcToggles({ showCc, showBcc, onCc, onBcc }: Readonly<{ showCc: boolean; showBcc: boolean; onCc: () => void; onBcc: () => void }>) {
  return (
    <span class="mail-cc-toggles">
      {showCc ? null : (
        <button type="button" class="mail-link-btn" onClick={onCc}>
          {t('mail.compose.cc')}
        </button>
      )}
      {showBcc ? null : (
        <button type="button" class="mail-link-btn" onClick={onBcc}>
          {t('mail.compose.bcc')}
        </button>
      )}
    </span>
  );
}

/** Bold to links, colours, the painter, then table and picture tools while one is picked, and the rest. */
export function FormatBar({ hidden, editor, onPastePlain }: Readonly<{ hidden: boolean; editor: MailEditor | null; onPastePlain: () => void }>) {
  if (hidden) return null;
  const inTable = !!editor?.isActive('table');
  const onImage = !!editor?.imageAt();
  return (
    <div class="mail-format-bar" role="toolbar" aria-label={t('mail.format.toolbar')}>
      {editor ? (
        <>
          {formatButtons(editor).map((item) => (
            <IconButton key={item.id} icon={item.icon} label={item.label} pressed={item.active} size="xs" onClick={item.run} />
          ))}
          <MenuButton icon="baseline" size="xs" label={t('mail.format.colours')} entries={colourMenu(editor)} />
          {inTable ? <MenuButton icon="table" size="xs" variant="soft" label={t('mail.format.tableTools')} entries={tableMenu(editor)} /> : null}
          {onImage ? <MenuButton icon="image" size="xs" variant="soft" label={t('mail.format.imageTools')} entries={imageMenu(editor)} /> : null}
          <MenuButton icon="more-horizontal" size="xs" label={t('mail.format.more')} entries={formatMenu(editor, onPastePlain)} />
          <IconButton icon="undo-2" label={t('mail.format.undo')} size="xs" onClick={() => editor.undo()} />
          <IconButton icon="redo-2" label={t('mail.format.redo')} size="xs" onClick={() => editor.redo()} />
        </>
      ) : null}
    </div>
  );
}

interface BodyEditorProps {
  readonly plain: boolean;
  readonly text: string;
  readonly onText: (value: string) => void;
  readonly host: Ref<HTMLDivElement>;
  readonly ready: boolean;
}

/** The plain text box (in the writing direction and language), or the host the rich editor mounts into. */
export function BodyEditor({ plain, text, onText, host, ready }: BodyEditorProps) {
  const { dir, lang } = writing();
  if (plain) return <TextArea class="mail-plain-editor" label={t('mail.compose.body')} hideLabel rows={12} maxRows={40} value={text} onValue={onText} dir={dir} lang={lang || undefined} spellcheck />;
  return (
    <div class="mail-editor" ref={host} style={composeStyle()}>
      {ready ? null : <span class="mail-editor-wait">{t('mail.compose.loadingEditor')}</span>}
    </div>
  );
}

export function SignaturePreview({ signature }: Readonly<{ signature: Signature | null }>) {
  if (!signature) return null;
  return (
    <div class="mail-signature-preview" aria-label={t('mail.compose.signature')}>
      <span class="mail-signature-label">{t('mail.compose.signature')}</span>
      <pre class="mail-signature-text">{signature.text}</pre>
    </div>
  );
}

/** The quoted (or forwarded) message under the editor: folded, shown on request, and whether it goes along. */
export function QuoteBox({ quote, forward, include, onInclude }: Readonly<{ quote: Signature | null; forward: boolean; include: boolean; onInclude: () => void }>) {
  const [open, setOpen] = useState(false);
  if (!quote) return null;
  return (
    <div class="mail-quote-box">
      <button type="button" class="mail-quote-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
        {forward ? t('mail.compose.forwardedMessage') : t('mail.compose.quotedText')}
      </button>
      <label class="mail-quote-include">
        <input type="checkbox" class="checkbox checkbox-xs" checked={include} onChange={onInclude} />
        {t('mail.compose.includeQuote')}
      </label>
      {open ? <pre class="mail-quote-text">{quote.text}</pre> : null}
    </div>
  );
}

interface UploadRowProps {
  readonly item: Upload;
  readonly onRemove: (item: Upload) => void;
  readonly onRename: (item: Upload) => void;
}

function UploadRow({ item, onRemove, onRename }: UploadRowProps) {
  const pending = !item.blobId && !item.error;
  return (
    <li class={cx('mail-upload', item.error && 'mail-upload-failed', item.asLink && 'mail-upload-link')}>
      <Icon name={item.asLink ? 'link' : fileIcon(item.type, item.name)} size={16} />
      <span class="mail-upload-name" title={item.name}>
        {item.name}
      </span>
      {item.asLink ? <span class="mail-upload-note">{t('mail.large.sharing')}</span> : null}
      <span class="mail-upload-size">{formatSize(item.size)}</span>
      {pending ? <progress class="progress progress-primary w-20" value={item.progress} max={1} aria-label={t('mail.compose.uploading', { name: item.name })} /> : null}
      {item.error ? <span class="text-error text-xs">{item.error}</span> : null}
      {item.asLink || pending ? null : <IconButton icon="pencil" size="xs" label={t('mail.compose.renameAttachment', { name: item.name })} onClick={() => onRename(item)} />}
      <IconButton icon="x" size="xs" label={pending ? t('mail.compose.cancelUpload', { name: item.name }) : t('mail.compose.removeAttachment', { name: item.name })} onClick={() => onRemove(item)} />
    </li>
  );
}

export function UploadList({ uploads, onRemove, onRename }: Readonly<{ uploads: readonly Upload[]; onRemove: (item: Upload) => void; onRename: (item: Upload) => void }>) {
  if (!uploads.length) return null;
  return (
    <ul class="mail-uploads" aria-label={t('mail.compose.attachments')}>
      {uploads.map((item) => (
        <UploadRow key={item.key} item={item} onRemove={onRemove} onRename={onRename} />
      ))}
    </ul>
  );
}

export interface MentionState {
  readonly query: MentionQuery;
  readonly items: readonly Suggestion[];
  readonly active: number;
}

/** People to @mention, under what's typed; picking one adds them to the message too. */
export function MentionMenu({ mention, onPick, onHover, onClose }: Readonly<{ mention: MentionState | null; onPick: (item: Suggestion) => void; onHover: (index: number) => void; onClose: () => void }>) {
  if (!mention?.items.length) return null;
  return (
    <Popover open anchor={pointAnchor(mention.query.left, mention.query.bottom)} onClose={onClose} role="listbox" label={t('mail.compose.mentionPeople')} class="mail-mention-menu">
      <ul class="mail-mention-list">
        {mention.items.map((item, index) => (
          <li
            key={item.email}
            role="option"
            aria-selected={index === mention.active}
            class={cx('mail-suggest-item', index === mention.active && 'mail-suggest-active')}
            onMouseDown={(event) => {
              event.preventDefault();
              onPick(item);
            }}
            onMouseEnter={() => onHover(index)}
          >
            <Avatar person={{ name: item.name, email: item.email, ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}) }} size={24} />
            <span class="mail-suggest-name">{item.name || item.email}</span>
            {item.name ? <span class="mail-suggest-email">{item.email}</span> : null}
          </li>
        ))}
      </ul>
    </Popover>
  );
}

/** "Drop files to attach", over the composer while files are dragged onto it. */
export function DropHint({ shown }: Readonly<{ shown: boolean }>) {
  if (!shown) return null;
  return (
    <div class="mail-composer-drop" aria-hidden="true">
      <Icon name="paperclip" size={24} />
      <span>{t('mail.compose.dropFiles')}</span>
    </div>
  );
}
