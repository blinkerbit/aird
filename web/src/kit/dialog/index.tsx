// Modal dialogs and sheets on the native <dialog> element (top layer, inert
// page, Escape built in). confirmDialog() and promptDialog() replace the
// browser's confirm() and prompt(); openDialog() shows a dialog of your own
// and waits for its answer. The shell mounts one <DialogHost/> for all three.
import { signal } from '@preact/signals';
import { Fragment, type ComponentChildren, type TargetedPointerEvent } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '@lib/i18n';
import { Button } from '../button';
import { cx } from '../cx';
import { focusInside } from '../focus';
import { TextField } from '../field';
import { Icon } from '../icons';
import { pushModalHost } from '../layer';
import { enter, exit } from '../motion';

export interface DialogProps {
  open: boolean;
  /**
   * Escape, the close button, or a press on the backdrop (when dismissable).
   * The dialog stays open until `open` turns false, so a parent that must keep
   * it (unsaved input, a transfer running) just doesn't.
   */
  onClose: () => void;
  /** Already translated. */
  title: string;
  description?: string;
  children?: ComponentChildren;
  /** Buttons, right-aligned; put the main action last. */
  footer?: ComponentChildren;
  size?: 'sm' | 'md' | 'lg' | 'full';
  /** A sheet rises from the bottom on phones and can be dragged down to close. */
  variant?: 'dialog' | 'sheet';
  /** Close on a backdrop press. Turn off while a form has unsaved input. */
  dismissable?: boolean;
  /** CSS selector of the element to focus first; defaults to the first focusable. */
  initialFocus?: string;
  /** Hide the title visually (still spoken). */
  hideTitle?: boolean;
  /** Called once the closing animation has finished and the dialog is gone. */
  onClosed?: () => void;
  class?: string;
}

const DISMISS_FRACTION = 0.25;
const DISMISS_VELOCITY = 0.6; // px per ms

export function Dialog(props: Readonly<DialogProps>) {
  const {
    open,
    onClose,
    title,
    description,
    children,
    footer,
    size = 'md',
    variant = 'dialog',
    dismissable = true,
    initialFocus,
    hideTitle = false,
    onClosed,
    class: className,
  } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const layers = useRef<HTMLDivElement>(null);
  const releaseLayers = useRef<(() => void) | null>(null);
  const titleId = useId();
  const descId = useId();
  const [shown, setShown] = useState(open);
  const returnTo = useRef<HTMLElement | null>(null);
  const drag = useRef<{ y: number; t: number; id: number } | null>(null);
  const unmounted = useRef(false);

  /** Focus back into the dialog if it has left (to <body>, after a press on plain text). */
  const holdFocus = () => {
    if (box.current && !ref.current?.contains(document.activeElement)) focusInside(box.current, initialFocus);
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open) {
      setShown(true);
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!el.open) el.showModal?.();
      if (layers.current && !releaseLayers.current) releaseLayers.current = pushModalHost(layers.current);
      enter(box.current, variant === 'sheet' ? 'rise' : 'scale', 'medium');
      if (box.current) focusInside(box.current, initialFocus);
      return;
    }
    if (!el.open) return;
    let cancelled = false;
    void exit(box.current, variant === 'sheet' ? 'rise' : 'scale', 'fast').then(() => {
      if (cancelled) return;
      el.close();
      releaseLayers.current?.();
      releaseLayers.current = null;
      setShown(false);
      if (returnTo.current?.isConnected) returnTo.current.focus({ preventScroll: true });
      onClosed?.();
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // A layout effect, so its cleanup exists from the first commit: a dialog that opens
  // and unmounts before Preact runs passive effects must still give back the layers,
  // or later toasts and popovers would render into its detached box.
  useLayoutEffect(
    () => () => {
      unmounted.current = true;
      ref.current?.close();
      releaseLayers.current?.();
      releaseLayers.current = null;
    },
    [],
  );

  const onPointerDownHandle = (event: TargetedPointerEvent<HTMLDivElement>) => {
    if (variant !== 'sheet') return;
    drag.current = { y: event.clientY, t: performance.now(), id: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    if (box.current) box.current.style.transition = 'none';
  };
  const onPointerMoveHandle = (event: TargetedPointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.id !== event.pointerId || !box.current) return;
    const dy = Math.max(0, event.clientY - start.y);
    box.current.style.transform = `translateY(${dy}px)`;
  };
  const onPointerUpHandle = (event: TargetedPointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    drag.current = null;
    const el = box.current;
    if (start?.id !== event.pointerId || !el) return;
    const dy = Math.max(0, event.clientY - start.y);
    const velocity = dy / Math.max(performance.now() - start.t, 1);
    el.style.transition = '';
    if (dy > el.offsetHeight * DISMISS_FRACTION || velocity > DISMISS_VELOCITY) {
      onClose();
    }
    el.style.transform = '';
  };

  return (
    <dialog
      ref={ref}
      class={cx('kit-dialog', `kit-dialog-${size}`, variant === 'sheet' && 'kit-sheet', className)}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onKeyDown={(event) => {
        // Escape gets here only when nothing inside took it (menus, popovers,
        // pickers and toasts stop it). The dialog asks onClose itself instead
        // of letting the browser send `cancel`: Chromium closes a dialog anyway
        // on a second Escape (a page may refuse a close request only after a
        // click or key press), behind the back of a parent that kept it open.
        // A dialog opened inside this one handles its own.
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
        if (!(event.target instanceof Element) || event.target.closest('dialog') !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onCancel={(event) => {
        // A close request that got past the keydown above (focus was outside
        // the dialog, or Android's back). If the parent keeps the dialog, take
        // focus back so the next Escape meets that keydown.
        event.preventDefault();
        onClose();
        holdFocus();
      }}
      // Closed by the browser, not by us (a close request it wouldn't let us
      // refuse) while the parent still has it open: show it again.
      onClose={() => {
        const el = ref.current;
        if (!el || el.open || !el.isConnected || !open || unmounted.current) return;
        el.showModal?.();
        holdFocus();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && dismissable) onClose();
      }}
    >
      {shown ? (
        <div ref={box} class="kit-dialog-box">
          {variant === 'sheet' ? (
            <div
              class="kit-sheet-handle"
              aria-hidden="true"
              onPointerDown={onPointerDownHandle}
              onPointerMove={onPointerMoveHandle}
              onPointerUp={onPointerUpHandle}
              onPointerCancel={onPointerUpHandle}
            >
              <span />
            </div>
          ) : null}
          <header class="kit-dialog-header">
            <div class="min-w-0 flex-1">
              <h2 id={titleId} class={cx('kit-dialog-title', hideTitle && 'sr-only')}>
                {title}
              </h2>
              {description ? (
                <p id={descId} class="kit-dialog-description">
                  {description}
                </p>
              ) : null}
            </div>
            <button type="button" class="btn btn-ghost btn-sm btn-square" aria-label={t('core.action.close')} onClick={onClose}>
              <Icon name="x" size={18} />
            </button>
          </header>
          {children ? <div class="kit-dialog-body">{children}</div> : null}
          {footer ? <footer class="kit-dialog-footer">{footer}</footer> : null}
        </div>
      ) : null}
      {/* Popovers, tooltips and toasts shown while this dialog is open. */}
      <div ref={layers} class="kit-dialog-layers" />
    </dialog>
  );
}

interface ConfirmRequest {
  kind: 'confirm';
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}
interface PromptRequest {
  kind: 'prompt';
  title: string;
  label: string;
  body?: string;
  value?: string;
  placeholder?: string;
  confirmLabel?: string;
  /** Returns an error message, or null when the text is fine. */
  validate?: (text: string) => string | null;
  resolve: (text: string | null) => void;
}
type Request = ConfirmRequest | PromptRequest;

/** Pending requests, oldest first, and ones still playing their closing animation. */
const requests = signal<readonly Request[]>([]);
const closing = signal<ReadonlySet<Request>>(new Set());

function push(request: Request): void {
  requests.value = [...requests.value, request];
}
/** Answered: the next request may show while this one animates away. */
function answered(request: Request): void {
  requests.value = requests.value.filter((item) => item !== request);
  closing.value = new Set([...closing.value, request]);
}
function gone(request: Request): void {
  const next = new Set(closing.value);
  next.delete(request);
  closing.value = next;
}

/** Ask a yes/no question. Resolves true when confirmed; Escape or Cancel resolve false. */
export function confirmDialog(options: Omit<ConfirmRequest, 'kind' | 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => push({ ...options, kind: 'confirm', resolve }));
}

/** Ask for one line of text. Resolves null when cancelled. */
export function promptDialog(options: Omit<PromptRequest, 'kind' | 'resolve'>): Promise<string | null> {
  return new Promise((resolve) => push({ ...options, kind: 'prompt', resolve }));
}

function ConfirmView({ request }: Readonly<{ request: ConfirmRequest }>) {
  const open = !closing.value.has(request);
  const settle = (ok: boolean) => {
    if (!open) return;
    request.resolve(ok);
    answered(request);
  };
  return (
    <Dialog
      open={open}
      onClose={() => settle(false)}
      onClosed={() => gone(request)}
      title={request.title}
      description={request.body}
      size="sm"
      initialFocus={request.danger ? '[data-cancel]' : '[data-confirm]'}
      footer={
        <>
          <Button variant="ghost" data-cancel="" onClick={() => settle(false)}>
            {request.cancelLabel ?? t('core.action.cancel')}
          </Button>
          <Button variant={request.danger ? 'danger' : 'primary'} data-confirm="" onClick={() => settle(true)}>
            {request.confirmLabel ?? t('core.action.ok')}
          </Button>
        </>
      }
    />
  );
}

function PromptView({ request }: Readonly<{ request: PromptRequest }>) {
  const open = !closing.value.has(request);
  const [text, setText] = useState(request.value ?? '');
  const [touched, setTouched] = useState(false);
  const error = touched ? (request.validate?.(text) ?? null) : null;
  const settle = (value: string | null) => {
    if (!open) return;
    request.resolve(value);
    answered(request);
  };
  const submit = () => {
    setTouched(true);
    if (request.validate?.(text)) return;
    settle(text);
  };
  return (
    <Dialog
      open={open}
      onClose={() => settle(null)}
      onClosed={() => gone(request)}
      title={request.title}
      description={request.body}
      size="sm"
      dismissable={false}
      initialFocus="input"
      footer={
        <>
          <Button variant="ghost" onClick={() => settle(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" onClick={submit}>
            {request.confirmLabel ?? t('core.action.ok')}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          label={request.label}
          value={text}
          onValue={(value) => {
            setText(value);
            setTouched(true);
          }}
          placeholder={request.placeholder}
          error={error}
        />
      </form>
    </Dialog>
  );
}

const views = new WeakMap<Request, number>();
let nextView = 1;
function viewKey(request: Request): number {
  let key = views.get(request);
  if (!key) {
    key = nextView++;
    views.set(request, key);
  }
  return key;
}

function RequestView({ request }: Readonly<{ request: Request }>) {
  return request.kind === 'confirm' ? <ConfirmView request={request} /> : <PromptView request={request} />;
}

/** What openDialog() hands the dialog it shows. */
export interface DialogSlot<T> {
  /** Give it to <Dialog open>: false once answered, so the dialog animates away. */
  readonly open: boolean;
  /** Answer: openDialog() resolves with `value` (null when cancelled) and the dialog closes. */
  readonly done: (value: T | null) => void;
  /** Give it to <Dialog onClosed>: the host then lets the dialog go. */
  readonly closed: () => void;
}

interface Custom {
  readonly id: number;
  readonly open: boolean;
  readonly view: (open: boolean) => ComponentChildren;
}
const customs = signal<readonly Custom[]>([]);
let nextCustom = 1;
/** A dialog that never reports its closing animation ended is let go after this long. */
const LET_GO_MS = 2000;

/**
 * Show a dialog of your own (a picker, a small form) and wait for its answer.
 * Several can be open at once, the newest on top, and a confirmDialog() or
 * promptDialog() asked from inside one shows above it. Resolves null when
 * cancelled.
 *
 *   const folder = await openDialog<string>((slot) => (
 *     <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title="…">…</Dialog>
 *   ));
 */
export function openDialog<T>(render: (slot: DialogSlot<T>) => ComponentChildren): Promise<T | null> {
  return new Promise((resolve) => {
    const id = nextCustom++;
    let answered = false;
    const closed = () => {
      customs.value = customs.value.filter((item) => item.id !== id);
    };
    const done = (value: T | null) => {
      if (answered) return;
      answered = true;
      resolve(value);
      customs.value = customs.value.map((item) => (item.id === id ? { ...item, open: false } : item));
      setTimeout(closed, LET_GO_MS);
    };
    customs.value = [...customs.value, { id, open: true, view: (open) => render({ open, done, closed }) }];
  });
}

/** Shows openDialog() dialogs, and confirmDialog() and promptDialog() requests one at a time. The shell mounts one. */
export function DialogHost() {
  const current = requests.value[0];
  const leaving = [...closing.value];
  return (
    <>
      {customs.value.map((item) => (
        <Fragment key={item.id}>{item.view(item.open)}</Fragment>
      ))}
      {leaving.map((request) => (
        <RequestView key={viewKey(request)} request={request} />
      ))}
      {current ? <RequestView key={viewKey(current)} request={current} /> : null}
    </>
  );
}
