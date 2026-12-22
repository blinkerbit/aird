// A reference as a chip: the kind's icon and the item's current title, a
// live part (a list's "3 of 8", a meeting's "Live now"), and grey states for
// deleted items and items you can't open. A button with a full label: hover
// (after a pause) or a press opens the peek, Shift+Enter opens it large, a
// long press or right click offers Copy reference, Open large and Remove.
//
//   <RefChip token={{ kind: 'list', name: 'groceries-nov7-ab12' }} />
//   <RefChip token={token} onRemove={() => drop(token)} settle />   // in an editor; settles in when picked
import type { RefObject, TargetedKeyboardEvent, TargetedMouseEvent, TargetedPointerEvent } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { RefToken, ResolvedRef } from '@contracts/refs';
import type { IconName } from '@contracts/ui';
import { t } from '@lib/i18n';
import { copyReference } from '@lib/refs/api';
import { KIND_ICONS, refDefNow, refOffNow } from '@lib/refs/registry';
import { cx } from '../cx';
import { useLongPress } from '../gestures';
import { Icon } from '../icons';
import { useContextMenu, type MenuEntry } from '../menu';
import { enter, pulse } from '../motion';
import { toast } from '../toast';
import { chipView, type ChipView } from './labels';
import { useOpenedRef } from './sealed';
import { closePeek, hoverChip, leaveChip, openRefViewer, peekOpenOn, togglePeek } from './state';

export interface RefChipProps {
  readonly token: RefToken & { readonly raw?: string };
  /** Shows Remove in its menu (editors, chip fields). */
  readonly onRemove?: () => void;
  /** Plays a quick fade and scale when it appears (just picked). */
  readonly settle?: boolean;
  /** A chip that does nothing when pressed (previews). */
  readonly inert?: boolean;
  readonly size?: 'sm' | 'md';
  readonly class?: string;
}

/** The chip's icon: a lock when you can't open it, a crossed circle when it's gone, else the kind's. */
function chipIcon(state: ChipView['state'], kindIcon: IconName): IconName {
  if (state === 'hidden') return 'lock';
  return state === 'gone' ? 'ban' : kindIcon;
}

/** Long press or right click: Copy reference, Open large, and Remove in editors. */
function chipMenu(token: RefToken, item: ResolvedRef | null, openLarge: () => void, onRemove?: () => void): MenuEntry[] {
  const entries: MenuEntry[] = [
    {
      id: 'copy',
      label: t('core.refs.copy'),
      icon: 'copy',
      run: async () => {
        await copyReference(token, item?.title ?? '');
        toast({ message: t('core.refs.copied'), tone: 'success', timeoutMs: 2000 });
      },
    },
    { id: 'large', label: t('core.refs.openLarge'), icon: 'maximize', disabled: !(item?.state === 'ok' && item.canOpen), run: openLarge },
  ];
  if (onRemove) entries.push({ id: 'remove', label: t('core.refs.remove'), icon: 'x', run: onRemove });
  return entries;
}

interface ChipContentProps {
  readonly token: RefToken;
  readonly view: ChipView;
  readonly icon: IconName;
  readonly size: 'sm' | 'md';
  readonly liveRef: RefObject<HTMLSpanElement | null>;
}

function ChipContent({ token, view, icon, size, liveRef }: ChipContentProps) {
  return (
    <>
      {token.kind === 'person' || token.kind === 'contact' ? null : <Icon name={icon} size={size === 'sm' ? 12 : 14} class="kit-ref-chip-icon" />}
      <span class="kit-ref-chip-title">{view.text}</span>
      {view.live ? (
        <span ref={liveRef} class={cx('kit-ref-chip-live', view.liveNow && 'kit-ref-chip-live-now')}>
          {view.liveNow ? <span class="kit-ref-live-dot" aria-hidden="true" /> : null}
          {view.live}
        </span>
      ) : null}
    </>
  );
}

export function RefChip({ token, onRemove, settle = false, inert = false, size = 'md', class: className }: RefChipProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const liveRef = useRef<HTMLSpanElement>(null);
  // A sealed title (end-to-end) opens on this device: '…' until then (./sealed).
  const entry = useOpenedRef(token);
  const def = refDefNow(token, entry.value);
  const off = refOffNow(token, entry.value);
  const view = chipView(token, entry, def, off);
  const menu = useContextMenu();
  const lastLive = useRef<string | null>(view.live);

  useLayoutEffect(() => {
    if (settle) enter(ref.current, 'scale', 'fast');
  }, []);
  // A result that changes (a list counting up, a poll closing) gives a small pop.
  useLayoutEffect(() => {
    if (lastLive.current !== null && view.live !== null && lastLive.current !== view.live) pulse(liveRef.current);
    lastLive.current = view.live;
  }, [view.live]);

  const openLarge = () => {
    const item = entry.value;
    if (item?.state === 'ok' && item.canOpen) openRefViewer(item, ref.current);
    else if (ref.current) togglePeek(ref.current, token, true);
  };
  const entries = chipMenu(token, entry.value, openLarge, onRemove);
  // The press that opened the menu (a long press) must not also open the peek.
  const menuAt = useRef(0);
  const longPress = useLongPress<HTMLButtonElement>((point) => {
    menuAt.current = Date.now();
    menu.openAt(point, entries, view.label);
  });

  // Off, or text nobody knows: plain text, no chip.
  if (view.state === 'plain' || view.state === 'off') {
    return (
      <span class={cx('kit-ref-text', className)} title={view.state === 'off' ? view.label : undefined} data-kind={token.kind}>
        {view.text}
      </span>
    );
  }

  const content = <ChipContent token={token} view={view} icon={chipIcon(view.state, def?.icon ?? KIND_ICONS[token.kind])} size={size} liveRef={liveRef} />;
  const classes = cx('kit-ref-chip', `kit-ref-chip-${size}`, className);

  if (inert) {
    return (
      <span class={classes} data-kind={token.kind} data-state={view.state} aria-label={view.label} role="img">
        {content}
      </span>
    );
  }

  const open = peekOpenOn(ref.current);
  return (
    <>
      <button
        ref={ref}
        type="button"
        class={classes}
        data-kind={token.kind}
        data-state={view.state}
        data-ref-chip=""
        aria-label={view.label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={view.state === 'loading' ? true : undefined}
        onPointerEnter={(event: TargetedPointerEvent<HTMLButtonElement>) => {
          if (event.pointerType === 'mouse') hoverChip(event.currentTarget, token);
        }}
        onPointerLeave={(event: TargetedPointerEvent<HTMLButtonElement>) => {
          if (event.pointerType === 'mouse') leaveChip(event.currentTarget);
        }}
        onPointerDown={longPress.onPointerDown}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onContextMenu={longPress.onContextMenu}
        onClick={(event: TargetedMouseEvent<HTMLButtonElement>) => {
          event.preventDefault();
          event.stopPropagation();
          if (Date.now() - menuAt.current < 800) return;
          // detail 0: Enter or Space (a keyboard "click"): focus goes into the card.
          togglePeek(event.currentTarget, token, event.detail === 0);
        }}
        onKeyDown={(event: TargetedKeyboardEvent<HTMLButtonElement>) => {
          if (event.key === 'Enter' && event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            openLarge();
          } else if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            closePeek();
          }
        }}
      >
        {content}
      </button>
      {menu.element}
    </>
  );
}
