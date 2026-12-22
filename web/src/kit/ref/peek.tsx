// The peek: a small view of the item with its main action. On desktop a
// popover that grows from the chip and doesn't trap focus (hover intent opens
// it, a grace period lets the pointer move into it, and moving to the next
// chip slides the card across); on phones a sheet from the bottom, a dialog
// that holds focus and can be dragged down to close. A skeleton shows while
// it loads and the content cross-fades in, in a card that keeps its size.
import type { VirtualElement } from '@floating-ui/dom';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RefKindDef, RefToken, ResolvedRef } from '@contracts/refs';
import { t } from '@lib/i18n';
import { copyReference } from '@lib/refs/api';
import { KIND_ICONS, kindDefNow, refDefNow, refOffNow } from '@lib/refs/registry';
import { ensureResolved } from '@lib/refs/resolve';
import { Button, IconButton } from '../button';
import { cx } from '../cx';
import { Dialog } from '../dialog';
import { Icon } from '../icons';
import { breakpoint } from '../layout/breakpoint';
import { motionMs } from '../motion';
import { Popover } from '../popover';
import { toast } from '../toast';
import { LinkedFrom, RefStateBody } from './body';
import { goneText, kindName, sectionName } from './labels';
import { useOpenedRef } from './sealed';
import { closePeek, enterCard, leaveCard, openRefViewer, peekState, type PeekRequest } from './state';

export interface RefPeekProps {
  readonly request: PeekRequest;
  /** Inside the phone sheet (the sheet has its own title and close button). */
  readonly sheet?: boolean;
}

function peekTitle(token: RefToken, item: ResolvedRef | null): string {
  const title = item?.title?.trim();
  if (title) return title;
  return item?.state === 'gone' ? goneText(token.kind, '') : token.name;
}

interface PeekActionsProps {
  readonly token: RefToken;
  readonly def: RefKindDef;
  readonly item: ResolvedRef;
  readonly onOpenLarge: () => void;
}

/** "Open large", "Go to ‹section›" and Copy reference, for an item you can open. */
function PeekActions({ token, def, item, onOpenLarge }: PeekActionsProps) {
  const section = sectionName(token.kind);
  return (
    <footer class="kit-ref-peek-actions">
      <Button size="sm" variant="soft" icon="maximize" onClick={onOpenLarge}>
        {t('core.refs.openLarge')}
      </Button>
      <a class="btn btn-ghost btn-sm kit-ref-goto" href={def.href(item)} onClick={() => closePeek()}>
        {section ? t('core.refs.goTo', { section }) : t('core.refs.open')}
        <Icon name="arrow-right" size={14} />
      </a>
      <span class="flex-1" />
      <IconButton
        icon="copy"
        label={t('core.refs.copy')}
        size="sm"
        onClick={async () => {
          await copyReference(token, item.title);
          toast({ message: t('core.refs.copied'), tone: 'success', timeoutMs: 2000 });
        }}
      />
    </footer>
  );
}

/** The card's content: header, the item by its state, "Linked from", and its actions. */
export function RefPeek({ request, sheet = false }: RefPeekProps) {
  const { token } = request;
  const card = useRef<HTMLDivElement>(null);
  const entry = useOpenedRef(token);
  const def = refDefNow(token, entry.value);
  const off = refOffNow(token, entry.value);
  const openedAt = useMemo(() => Date.now(), [request.id]);
  // Access is checked each time a peek opens, never taken from an earlier answer.
  useEffect(() => {
    ensureResolved([token], true);
  }, [request.id]);
  const fresh = entry.at >= openedAt;
  const item = entry.value;
  const openable = fresh && item?.state === 'ok' && item.canOpen;
  const title = peekTitle(token, item);
  const openLarge = () => {
    if (item && openable) openRefViewer(item, card.current, request.anchor);
  };
  return (
    <div
      ref={card}
      class={cx('kit-ref-peek-card', sheet && 'kit-ref-peek-sheet')}
      data-kind={token.kind}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') enterCard();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') leaveCard();
      }}
    >
      {sheet ? null : (
        <header class="kit-ref-peek-head">
          <Icon name={def?.icon ?? KIND_ICONS[token.kind]} size={16} class="kit-ref-peek-icon" />
          <div class="min-w-0 flex-1">
            <p class="kit-ref-peek-title" data-ref-title="">
              {title}
            </p>
            <p class="kit-ref-peek-kind">{kindName(token.kind, def)}</p>
          </div>
          {entry.offline ? <span class="kit-ref-offline">{t('core.refs.offline')}</span> : null}
        </header>
      )}
      {sheet && entry.offline ? <span class="kit-ref-offline">{t('core.refs.offline')}</span> : null}
      <div class="kit-ref-peek-body">
        <RefStateBody token={token} entry={entry} def={def} off={off} fresh={fresh} mode="peek" onOpenLarge={openLarge} onClose={closePeek} />
      </div>
      {openable ? <LinkedFrom token={token} /> : null}
      {openable && def && item ? <PeekActions token={token} def={def} item={item} onOpenLarge={openLarge} /> : null}
    </div>
  );
}

/** Where the last press went: a press on another chip switches the peek instead of closing it. */
let lastPress: Element | null = null;
function notePress(event: PointerEvent): void {
  lastPress = event.target instanceof Element ? event.target : null;
}

/** Ask the open popover to place itself again (after its chip changed under the same card). */
function reposition(): void {
  const target: EventTarget = globalThis.visualViewport ?? globalThis;
  target.dispatchEvent(new Event('scroll'));
}

function DesktopPeek({ request }: { readonly request: PeekRequest | null }) {
  // One anchor for the card's whole life, following the current chip: a new
  // chip moves the card (sliding) instead of opening a new one.
  const chip = useRef<HTMLElement | null>(request?.anchor ?? null);
  const lastRect = useRef<DOMRect | null>(null);
  if (request) chip.current = request.anchor;
  const anchor = useMemo<VirtualElement>(
    () => ({
      getBoundingClientRect: () => {
        const el = chip.current;
        if (el?.isConnected) lastRect.current = el.getBoundingClientRect();
        else if (el) setTimeout(() => closePeek(), 0);
        return lastRect.current ?? new DOMRect();
      },
      get contextElement() {
        return chip.current ?? undefined;
      },
    }),
    [],
  );
  const [sliding, setSliding] = useState(false);
  useLayoutEffect(() => {
    if (!request?.slid) return;
    setSliding(true);
    reposition();
    const timer = setTimeout(() => setSliding(false), Math.max(motionMs('medium'), 1) + 50);
    return () => clearTimeout(timer);
  }, [request?.id]);
  useEffect(() => {
    document.addEventListener('pointerdown', notePress, true);
    return () => document.removeEventListener('pointerdown', notePress, true);
  }, []);
  const entry = useOpenedRef(request?.token ?? null);
  const title = request ? entry.value?.title?.trim() || request.token.name : '';
  return (
    <Popover
      anchor={request ? anchor : null}
      open={!!request}
      onClose={(reason) => {
        // A press on a chip: its own click switches or closes the peek.
        if (reason === 'outside' && lastPress?.closest('[data-ref-chip]')) return;
        closePeek();
      }}
      role="dialog"
      label={title}
      placement="bottom-start"
      focus={request?.keyboard ? true : false}
      class={cx('kit-ref-peek', sliding && 'kit-ref-peek-sliding')}
    >
      {request ? <RefPeek request={request} /> : null}
    </Popover>
  );
}

function SheetPeek({ request }: { readonly request: PeekRequest | null }) {
  // Keep drawing the last card while the sheet slides away.
  const last = useRef<PeekRequest | null>(request);
  if (request) last.current = request;
  const shown = last.current;
  const entry = useOpenedRef(shown?.token ?? null);
  if (!shown) return null;
  const title = entry.value?.title?.trim() || shown.token.name;
  return (
    <Dialog
      open={!!request}
      onClose={closePeek}
      onClosed={() => {
        if (!peekState.peek()) last.current = null;
      }}
      title={title}
      description={kindName(shown.token.kind, kindDefNow(shown.token.kind))}
      variant="sheet"
      size="sm"
      class="kit-ref-sheet"
    >
      <RefPeek request={shown} sheet />
    </Dialog>
  );
}

/** The one peek on the page: a popover on desktop and tablets, a sheet on phones. */
export function RefPeekHost() {
  const request = peekState.value;
  const phone = breakpoint().value === 'phone';
  return phone ? <SheetPeek request={request} /> : <DesktopPeek request={request} />;
}

/** The token a peek is open for, if any (for tests and callers that track it). */
export function openPeekToken(): RefToken | null {
  return peekState.value?.token ?? null;
}
