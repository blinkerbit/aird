// A horizontal finger swipe on a message starts a reply. Either direction
// does that. A vertical move stays a scroll. Mouse and keyboard keep the
// reply button and the message menu.
import type { JSX, TargetedPointerEvent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { swipeTracker, type LongPressHandlers, type SwipeState } from '@kit/gestures';
import { Icon } from '@kit/icons';
import { findTokens } from '@lib/refs/parse';
import { t } from '@shell';
import { bodyText } from '../data/format';

/** How far a finger travels before the reply arms. */
export const REPLY_SWIPE_PX = 64;
/** The bubble stops here so a long swipe cannot drag it off the thread. */
const REPLY_SLIDE_MAX = 72;

const MEDIA = 'audio, video, input, textarea, select, [contenteditable="true"]';

function blocksSwipe(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(MEDIA) !== null;
}

const QUOTE_MAX = 80;

/** The quote the reply bar shows, the same text the reply button uses. A reference is never cut in two (it shows as a chip). */
export function replyQuote(text: string): string {
  const whole = bodyText(text) || t('chat.msg.message');
  if (whole.length <= QUOTE_MAX) return whole;
  const cut = findTokens(whole).find((token) => token.start < QUOTE_MAX && token.end > QUOTE_MAX);
  return whole.slice(0, cut ? cut.end : QUOTE_MAX);
}

export function slideTransform(offset: number): string {
  const capped = Math.sign(offset) * Math.min(Math.abs(offset), REPLY_SLIDE_MAX);
  return `translateX(${capped}px)`;
}

interface SwipeBind {
  onPointerDown: (event: TargetedPointerEvent<HTMLDivElement>) => void;
  /** True once this gesture is a horizontal swipe, so a long-press must not also open. */
  onPointerMove: (event: TargetedPointerEvent<HTMLDivElement>) => boolean;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onClickCapture: (event: MouseEvent) => void;
}

export interface MessageSwipe {
  readonly swipe: SwipeState;
  /** True while the active pointer is a finger or a pen, so a touch swipe is not also a drag. */
  readonly finger: { current: boolean };
  readonly handlers: SwipeBind;
}

/**
 * Track one message swipe. `enabled` is read at gesture time, so select mode
 * can turn the gesture off without recreating the tracker.
 */
export function useMessageSwipe(onReply: () => void, enabled: boolean): MessageSwipe {
  const [swipe, setSwipe] = useState<SwipeState>({ offset: 0, armed: null });
  const reply = useRef(onReply);
  reply.current = onReply;
  const allow = useRef(enabled);
  allow.current = enabled;
  const dragged = useRef(false);
  const swallow = useRef(false);
  const dropSwallow = useRef<number | undefined>(undefined);
  const finger = useRef(false);
  useEffect(() => () => clearTimeout(dropSwallow.current), []);
  const tracker = useRef<ReturnType<typeof swipeTracker> | null>(null);
  if (!tracker.current) {
    tracker.current = swipeTracker({
      width: () => REPLY_SWIPE_PX,
      threshold: 1,
      enabled: () => allow.current,
      onChange: (next) => {
        if (next.offset !== 0) dragged.current = true;
        setSwipe(next);
      },
      onCommit: () => {
        navigator.vibrate?.(10);
        reply.current();
      },
    });
  }
  const handlers: SwipeBind = {
    onPointerDown(event) {
      clearTimeout(dropSwallow.current);
      dragged.current = false;
      swallow.current = false;
      finger.current = event.pointerType !== 'mouse';
      if (!allow.current || blocksSwipe(event.target)) return;
      tracker.current?.down(event);
    },
    onPointerMove(event) {
      tracker.current?.move(event);
      return dragged.current;
    },
    onPointerUp() {
      const moved = dragged.current;
      tracker.current?.up();
      dragged.current = false;
      if (!moved) return;
      // The click that follows this release must not activate whatever is under the finger.
      swallow.current = true;
      clearTimeout(dropSwallow.current);
      dropSwallow.current = window.setTimeout(() => {
        swallow.current = false;
      }, 0);
    },
    onPointerCancel() {
      dragged.current = false;
      swallow.current = false;
      tracker.current?.cancel();
    },
    onClickCapture(event) {
      if (!swallow.current) return;
      swallow.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
  return { swipe, finger, handlers };
}

/** Run the swipe and the long-press together. A swipe cancels the press. */
export function withLongPress(swipe: SwipeBind, press: LongPressHandlers<HTMLDivElement>) {
  return {
    onPointerDown(event: TargetedPointerEvent<HTMLDivElement>) {
      swipe.onPointerDown(event);
      press.onPointerDown(event);
    },
    onPointerMove(event: TargetedPointerEvent<HTMLDivElement>) {
      if (swipe.onPointerMove(event)) press.onPointerCancel();
      else press.onPointerMove(event);
    },
    onPointerUp() {
      swipe.onPointerUp();
      press.onPointerUp();
    },
    onPointerCancel() {
      swipe.onPointerCancel();
      press.onPointerCancel();
    },
    onClickCapture: swipe.onClickCapture,
    onContextMenu: press.onContextMenu,
  };
}

/** The reply mark that grows in the gap the bubble leaves. Hidden from the accessibility tree. */
export function SwipeReplyHint({ swipe }: Readonly<{ swipe: SwipeState }>): JSX.Element | null {
  if (swipe.offset === 0) return null;
  const progress = Math.min(Math.abs(swipe.offset) / REPLY_SWIPE_PX, 1);
  return (
    <span
      class="chat-swipe-reply"
      data-side={swipe.offset > 0 ? 'start' : 'end'}
      data-armed={swipe.armed ? '' : undefined}
      style={{ transform: `translateY(-50%) scale(${0.7 + 0.3 * progress})` }}
      aria-hidden="true"
    >
      <Icon name="reply" size={16} />
    </span>
  );
}
