// What's linked to a conversation, as chips above the composer: lists and
// polls (a chip opens the item; its access icon says who can open it and, for
// whoever may change that, opens a small popover; its × unlinks it after
// asking), and pinned emails, events and files (reference chips: who can open
// one shows on the chip; × takes it off). "Pin" opens the picker for every
// kind that can go here. The refs it loads are shared with the cards in the
// conversation.
import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { RefKind } from '@contracts/refs';
import { IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { RefChip, RefPicker } from '@kit/ref';
import { toast } from '@kit/toast';
import { navigate, t, useMe } from '@shell';
import { pinToShelf } from '../../data/access';
import { chatApi } from '../../data/api';
import { collabHref } from '../../data/collab';
import { dropPin, dropRef, loadRefs, pinsOf, refsOf } from '../../data/refs';
import { collabTick } from '../../data/store';
import type { ChatPin, ChatRef } from '../../data/types';
import { ChipAccess, refTitle } from '../access';

/** The conversation whose "Pin to this chat" picker is open (the header menu opens it too). */
export const pinPickerFor = signal('');

/** What can be pinned here: lists, polls and meetings with their sections, and emails, events and files. */
export function pinKinds(plugins: Readonly<Record<string, boolean | undefined>>): RefKind[] {
  const kinds: RefKind[] = [];
  if (plugins['lists']) kinds.push('list');
  if (plugins['polls']) kinds.push('poll');
  if (plugins['meet']) kinds.push('meet');
  kinds.push('mail', 'event', 'file');
  return kinds;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t('chat.msg.failed');
}

async function unlink(convId: string, ref: ChatRef): Promise<void> {
  const ok = await confirmDialog({
    title: t('chat.shelf.removeTitle'),
    body: t('chat.shelf.removeBody', { name: refTitle(ref) || ref.ref_token || ref.token || ref.kind }),
    confirmLabel: t('chat.shelf.remove'),
    danger: true,
  });
  if (!ok) return;
  try {
    await chatApi.removeRefs(convId, [{ kind: ref.kind, id: ref.id }]);
    dropRef(convId, ref.kind, ref.id);
  } catch (error) {
    toast({ message: errorText(error), tone: 'error' });
  }
}

async function unpin(convId: string, pin: ChatPin): Promise<void> {
  const ok = await confirmDialog({
    title: t('chat.shelf.unpinTitle'),
    body: t('chat.shelf.unpinBody', { name: pin.title || pin.ref_token }),
    confirmLabel: t('chat.shelf.unpin'),
    danger: true,
  });
  if (!ok) return;
  try {
    await chatApi.removeRefs(convId, [{ kind: pin.kind, id: pin.id }]);
    dropPin(convId, pin.kind, pin.id);
  } catch (error) {
    toast({ message: errorText(error), tone: 'error' });
  }
}

export function CollabShelf({ convId }: Readonly<{ convId: string }>) {
  const who = useMe();
  const plugins = who?.plugins ?? {};
  const collab = plugins['lists'] === true || plugins['polls'] === true;
  const tick = collabTick.value;
  const anchor = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    loadRefs(convId).catch(() => undefined);
  }, [convId, tick]);
  const shown = collab ? refsOf(convId).filter((r) => r.active !== false && (r.kind === 'list' || r.kind === 'poll')) : [];
  const pins = pinsOf(convId);
  const picking = pinPickerFor.value === convId;
  const kinds = pinKinds(plugins);
  const picker = (
    <RefPicker
      open={picking}
      anchor={anchor.current}
      kinds={kinds}
      onPick={(option) => {
        pinPickerFor.value = '';
        void pinToShelf(convId, option).then((done) => {
          if (done) toast({ message: t('chat.shelf.pinned', { title: option.title }), tone: 'success', timeoutMs: 3000 });
        });
      }}
      onClose={() => (pinPickerFor.value = '')}
    />
  );
  if (!shown.length && !pins.length) {
    return (
      <>
        <span ref={anchor} class="chat-shelf-anchor" aria-hidden="true" />
        {picker}
      </>
    );
  }
  return (
    <ul class="chat-shelf" aria-label={t('chat.shelf.label')}>
      {shown.map((ref) => (
        <li key={`${ref.kind}:${ref.id}`} class="chat-chip chat-shelf-item">
          <button type="button" class="chat-shelf-open" onClick={() => navigate(collabHref(ref.kind, ref.id, ref.slug))}>
            <Icon name={ref.kind === 'poll' ? 'vote' : 'list-checks'} size={14} />
            <span class="chat-chip-name">{refTitle(ref) || ref.ref_token || ref.token || ref.kind}</span>
          </button>
          <ChipAccess convId={convId} chip={ref} />
          <IconButton icon="x" label={t('chat.shelf.removeNamed', { name: refTitle(ref) || ref.kind })} size="xs" variant="ghost" onClick={() => unlink(convId, ref)} />
        </li>
      ))}
      {pins.map((pin) => (
        <li key={`${pin.kind}:${pin.id}`} class="chat-chip chat-shelf-item chat-shelf-pin" data-state={pin.state}>
          <RefChip token={{ kind: pin.kind, name: pin.name }} size="sm" />
          <IconButton icon="x" label={t('chat.shelf.unpinNamed', { name: pin.title || pin.ref_token })} size="xs" variant="ghost" onClick={() => unpin(convId, pin)} />
        </li>
      ))}
      <li class="chat-shelf-add">
        <span ref={anchor}>
          <IconButton icon="pin" label={t('chat.shelf.pin')} size="xs" variant="ghost" pressed={picking} onClick={() => (pinPickerFor.value = picking ? '' : convId)} />
        </span>
        {picker}
      </li>
    </ul>
  );
}
