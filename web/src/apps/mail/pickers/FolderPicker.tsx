// Pick a folder: type to filter, recent folders first, arrows and Enter, or
// make a new one on the spot. Used by Move to, Copy to, rules and filters.
import { useMemo, useState } from 'preact/hooks';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { SearchField } from '@kit/field';
import { cx } from '@kit/cx';
import { getSetting, setSetting, t } from '@shell';
import { flattenTree, mailboxIcon, mailboxName, mailboxPath, type MailboxSet } from '../data/mailboxes';
import { createFolder } from '../data/folders';
import type { Mailbox } from '../data/types';

export interface FolderPickerProps {
  readonly title: string;
  readonly set: MailboxSet;
  /** Folders that can't be picked (the one the mail is in). */
  readonly exclude?: ReadonlySet<string>;
  readonly confirmLabel?: string;
  /** Offer the top level too (moving a folder), with this label; picking it gives TOP_LEVEL. */
  readonly topLevel?: string;
  readonly onDone: (id: string | null) => void;
}

/** What the picker gives for "top level". */
export const TOP_LEVEL = '';

const RECENT = 'mail.recent_folders';

export function rememberFolder(account: string, id: string): void {
  const key = `${account}\n${id}`;
  const recent = getSetting<readonly string[]>(RECENT) ?? [];
  void setSetting(RECENT, [key, ...recent.filter((item) => item !== key)].slice(0, 8));
}

export function FolderPicker({ title, set, exclude, confirmLabel, topLevel, onDone }: Readonly<FolderPickerProps>) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [creating, setCreating] = useState(false);
  const recent = (getSetting<readonly string[]>(RECENT) ?? []).filter((key) => key.startsWith(`${set.account}\n`)).map((key) => key.slice(set.account.length + 1));
  const choices = useMemo(() => {
    const all = flattenTree(set.tree).map((node) => node.mailbox).filter((box) => !exclude?.has(box.id) && box.myRights?.mayAddItems !== false);
    const lower = text.trim().toLowerCase();
    const matching = lower ? all.filter((box) => mailboxPath(box, set.byId).toLowerCase().includes(lower) || mailboxName(box).toLowerCase().includes(lower)) : all;
    const recentBoxes = lower ? [] : recent.map((id) => matching.find((box) => box.id === id)).filter((box): box is Mailbox => !!box).slice(0, 4);
    return [...recentBoxes.map((box) => ({ box, recent: true })), ...matching.filter((box) => !recentBoxes.includes(box)).map((box) => ({ box, recent: false }))];
  }, [text, set, exclude]);
  const exact = choices.some(({ box }) => mailboxName(box).toLowerCase() === text.trim().toLowerCase());

  const pick = (id: string) => {
    rememberFolder(set.account, id);
    onDone(id);
  };
  const create = async () => {
    const name = text.trim();
    if (!name) return;
    setCreating(true);
    try {
      const done = createFolder(set.account, name, null, t('mail.folder.created', { name }));
      const [outcome] = await done.done;
      const id = outcome?.created.folder;
      if (id) pick(id);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={title}
      size="sm"
      initialFocus="input"
      footer={
        <Button variant="ghost" onClick={() => onDone(null)}>
          {t('mail.picker.cancel')}
        </Button>
      }
    >
      <div
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActive(Math.min(active + 1, choices.length - 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActive(Math.max(active - 1, 0));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            const choice = choices[active];
            if (choice) pick(choice.box.id);
            else if (text.trim()) void create();
          }
        }}
      >
        <SearchField
          label={t('mail.picker.filter')}
          hideLabel
          placeholder={t('mail.picker.filter')}
          value={text}
          onValue={(value) => {
            setText(value);
            setActive(0);
          }}
        />
        {topLevel && !text.trim() ? (
          <Button variant="ghost" icon="folder-tree" block class="mail-picker-top" onClick={() => onDone(TOP_LEVEL)}>
            {topLevel}
          </Button>
        ) : null}
        <ul class="mail-picker-list" role="listbox" aria-label={confirmLabel ?? title}>
          {choices.map(({ box, recent: isRecent }, index) => (
            <li
              key={`${isRecent ? 'r' : 'a'}-${box.id}`}
              role="option"
              aria-selected={index === active}
              class={cx('mail-picker-item', index === active && 'mail-picker-active')}
              onClick={() => pick(box.id)}
              onMouseEnter={() => setActive(index)}
            >
              <Icon name={isRecent ? 'history' : mailboxIcon(box)} size={16} />
              <span class="truncate">{text ? mailboxPath(box, set.byId) : mailboxName(box)}</span>
            </li>
          ))}
        </ul>
        {text.trim() && !exact ? (
          <Button variant="soft" icon="folder-plus" busy={creating} onClick={create} class="mt-2">
            {t('mail.picker.create', { name: text.trim() })}
          </Button>
        ) : null}
      </div>
    </Dialog>
  );
}
