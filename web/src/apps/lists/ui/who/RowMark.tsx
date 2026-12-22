// The right end of a changed row: the changer's 16 px avatar, "new" or
// "edited" where the row can't show it by itself, and their name for a few
// seconds after a live change. Hovering the row (after a moment), focusing
// the mark, tapping it or holding it on a phone shows the row's history; for
// an edit it starts with the old text struck through.
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { useLongPress } from '@kit/gestures';
import { Popover } from '@kit/popover';
import { t } from '@shell';
import { firstName } from '../../data/who';
import type { RowChange } from './view';

const HOVER_MS = 500;
/** A click this soon after a long press opened the history is the same press ending. */
const PRESS_END_MS = 700;

function spoken(change: RowChange): string {
  const name = change.by.name || change.by.username;
  if (change.live) return t('lists.who.liveBy', { name });
  switch (change.change) {
    case 'added':
      return t('lists.who.mark.added', { name });
    case 'edited':
      return t('lists.who.mark.edited', { name });
    case 'checked':
      return t('lists.who.mark.checked', { name });
    case 'unchecked':
      return t('lists.who.mark.unchecked', { name });
    case 'notes':
      return t('lists.who.mark.notes', { name });
    case 'due':
      return t('lists.who.mark.due', { name });
    default:
      return t('lists.who.mark.changed', { name });
  }
}

export interface RowMarkProps {
  readonly change: RowChange;
  /** The row's text now (shown after the old text of an edit). */
  readonly text: string;
  /** The pointer is over the row (mouse). */
  readonly hover: boolean;
}

export function RowMark({ change, text, hover }: Readonly<RowMarkProps>) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  // 'hover' follows the row's hover and the mark's focus; 'held' stays until a press elsewhere.
  const [open, setOpen] = useState<'hover' | 'held' | null>(null);
  const heldAt = useRef(0);
  const press = useLongPress<HTMLButtonElement>(() => {
    heldAt.current = Date.now();
    setOpen('held');
  });
  const hasHistory = change.history !== '' || change.before !== null;

  useEffect(() => {
    if (!hover) {
      setOpen((current) => (current === 'hover' ? null : current));
      return;
    }
    const timer = setTimeout(() => setOpen((current) => current ?? 'hover'), HOVER_MS);
    return () => clearTimeout(timer);
  }, [hover]);

  useEffect(() => {
    if (open !== 'held') return;
    const away = (event: PointerEvent) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);

  let chip: string | null = null;
  if (change.change === 'added') chip = t('lists.who.new');
  else if (change.change === 'edited') chip = t('lists.who.edited');
  const shown = open !== null && hasHistory;

  return (
    <>
      <button
        ref={anchor}
        type="button"
        class="lists-who"
        aria-label={spoken(change)}
        aria-describedby={shown ? id : undefined}
        aria-expanded={hasHistory ? open === 'held' : undefined}
        onClick={() => {
          if (Date.now() - heldAt.current < PRESS_END_MS) return;
          setOpen(open === 'held' ? null : 'held');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation();
            setOpen(null);
          }
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(':focus-visible')) setOpen((current) => current ?? 'hover');
        }}
        onBlur={() => setOpen((current) => (current === 'hover' ? null : current))}
        onPointerDown={press.onPointerDown}
        onPointerMove={press.onPointerMove}
        onPointerUp={press.onPointerUp}
        onPointerCancel={press.onPointerCancel}
        onContextMenu={(event) => {
          // The row's own menu stays on the rest of the row.
          event.stopPropagation();
          press.onContextMenu(event);
        }}
      >
        {change.live ? (
          <span class="lists-who-name" aria-hidden="true">
            {firstName(change.by)}
          </span>
        ) : null}
        {chip ? (
          <span class="lists-who-chip" aria-hidden="true">
            {chip}
          </span>
        ) : null}
        <Avatar person={{ username: change.by.username, name: change.by.name }} size={16} label="" class="lists-avatar" />
      </button>
      <Popover anchor={anchor.current} open={shown} onClose={() => setOpen(null)} placement="bottom-end" gap={6} role="tooltip" id={id} layer="tooltip" class="kit-tooltip lists-history">
        {change.before !== null ? (
          <p class="lists-history-edit">
            <s>{change.before || t('lists.item.empty')}</s>
            <span aria-hidden="true"> → </span>
            <span class="sr-only">{t('lists.who.now')}</span>
            {text || t('lists.item.empty')}
          </p>
        ) : null}
        {change.history ? <p>{change.history}</p> : null}
      </Popover>
    </>
  );
}
