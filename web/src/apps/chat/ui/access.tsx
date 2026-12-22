// Who can open a list or poll linked to a chat: the icon and words the shelf
// chip and the card in the conversation show, and the chip's popover that
// changes it (include people who join later in a group; make a public item
// open only to the chat). Changes show at once and go back if refused.
import { useState } from 'preact/hooks';
import type { IconName, MessageKey } from '@contracts/ui';
import { Button, IconButton } from '@kit/button';
import { Check } from '@kit/field';
import { Icon } from '@kit/icons';
import { Popover } from '@kit/popover';
import { isSealedText, openedText } from '@kit/ref';
import { toast } from '@kit/toast';
import { Tooltip } from '@kit/tooltip';
import { t } from '@shell';
import { changeAccess } from '../data/refs';
import type { ChatRef, RefAccess, RefAccessChange } from '../data/types';

/**
 * A linked list's or poll's title as shown. In an end-to-end list or poll it
 * is sealed (list:<id> title, poll:<id> question) and opens on this device:
 * '…' while it opens, '🔒' when it can't.
 */
export function refTitle(ref: Pick<ChatRef, 'kind' | 'id' | 'title'>): string {
  const title = ref.title ?? '';
  if (!isSealedText(title)) return title;
  return openedText({ title, space: `${ref.kind}:${ref.id}`, field: ref.kind === 'poll' ? 'question' : 'title' });
}

const ICONS: Readonly<Record<RefAccess, IconName>> = { chat: 'lock', 'chat-live': 'users', people: 'lock', public: 'globe' };
const WORDS: Readonly<Record<RefAccess, MessageKey>> = {
  chat: 'chat.access.chat',
  'chat-live': 'chat.access.chatLive',
  people: 'chat.access.people',
  public: 'chat.access.public',
};

/** The access a ref carries, if the server sent one this page knows. */
export function accessOf(ref: ChatRef | undefined): RefAccess | null {
  const access = ref?.access;
  return access && Object.hasOwn(ICONS, access) ? access : null;
}

export function accessIcon(access: RefAccess): IconName {
  return ICONS[access];
}

export function accessWords(access: RefAccess): string {
  return t(WORDS[access]);
}

/** One muted line under a card's title: who can open the item. */
export function AccessLine({ access }: Readonly<{ access: RefAccess }>) {
  return (
    <span class="chat-card-access" data-access={access}>
      <Icon name={accessIcon(access)} size={12} />
      <span>{accessWords(access)}</span>
    </span>
  );
}

/**
 * The access icon on a shelf chip. When the viewer may change it (a group, or
 * a public item), pressing it opens a small popover; otherwise its tooltip
 * and label say who can open the item.
 */
export function ChipAccess({ convId, chip }: Readonly<{ convId: string; chip: ChatRef }>) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const access = accessOf(chip);
  if (!access) return null;
  const name = refTitle(chip) || chip.token || chip.kind;
  const who = t('chat.access.who', { name, who: accessWords(access) });
  const group = chip.group === true;
  const changeable = chip.canChange === true && (group || access === 'public');
  if (!changeable) {
    return (
      <Tooltip label={who}>
        <span class="chat-shelf-access" role="img" aria-label={who} data-access={access}>
          <Icon name={accessIcon(access)} size={14} />
        </span>
      </Tooltip>
    );
  }
  const open = anchor !== null;
  const change = (next: RefAccessChange) => changeAccess(convId, chip.kind, chip.id, next);
  const failed = () => toast({ message: t('chat.access.failed'), tone: 'error' });
  const setFollow = (follow: boolean) => {
    setBusy(true);
    void change({ follow })
      .catch(failed)
      .finally(() => setBusy(false));
  };
  return (
    <>
      <IconButton
        icon={accessIcon(access)}
        label={who}
        size="xs"
        variant="ghost"
        class={open ? 'chat-shelf-access-btn btn-active' : 'chat-shelf-access-btn'}
        data-access={access}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => setAnchor(open ? null : event.currentTarget)}
      />
      <Popover anchor={anchor} open={open} onClose={() => setAnchor(null)} role="dialog" label={t('chat.access.title', { name })} placement="top-start" focus class="chat-access-pop">
        <p class="chat-access-now">
          <Icon name={accessIcon(access)} size={16} />
          <span>{accessWords(access)}</span>
        </p>
        {access === 'public' ? (
          <Button size="sm" variant="secondary" icon="lock" onClick={() => change({ chatOnly: true })} onError={failed}>
            {t('chat.access.chatOnly')}
          </Button>
        ) : (
          <Check
            variant="switch"
            size="sm"
            class="chat-access-switch"
            label={t('chat.access.follow')}
            description={t('chat.access.followHint')}
            checked={chip.follow === true}
            disabled={busy}
            onChange={setFollow}
          />
        )}
      </Popover>
    </>
  );
}
