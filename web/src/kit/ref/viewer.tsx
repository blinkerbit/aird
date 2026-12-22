// "Open large": the item's own full view (a list, a poll, the mail reader, an
// event, the file viewer) over the current screen; a large window on desktop,
// full screen on a phone. Back or Esc returns where you were; "Go to Lists"
// leaves for the section. The card grows into it (a view transition where the
// browser has them, the dialog's scale and fade elsewhere), and closing
// shrinks it back into the chip. The shell mounts one host (RefHost).
import { useLayoutEffect, useRef } from 'preact/hooks';
import { t } from '@lib/i18n';
import { copyReference } from '@lib/refs/api';
import { kindDefNow, refDefNow, refOffNow } from '@lib/refs/registry';
import { IconButton } from '../button';
import { Dialog } from '../dialog';
import { Icon } from '../icons';
import { toast } from '../toast';
import { LinkedFrom, RefStateBody } from './body';
import { kindName, sectionName } from './labels';
import { useOpenedRef, withOpenedTitle } from './sealed';
import { bindViewerBox, closeRefViewer, nameForTransition, viewerClosed, viewerDrawn, viewerState, type ViewerRequest } from './state';

function ViewerBody({ request }: { readonly request: ViewerRequest }) {
  const token = { kind: request.item.kind, name: request.item.name };
  const entry = useOpenedRef(token);
  const def = refDefNow(token, entry.value);
  const off = refOffNow(token, entry.value);
  // The item came from a peek or page that just checked it; live updates keep it current.
  const shown = entry.value ? entry : { ...entry, value: withOpenedTitle(request.item), at: Date.now() };
  return (
    <div class="kit-ref-viewer-body">
      <RefStateBody token={token} entry={shown} def={def} off={off} fresh mode="view" onOpenLarge={() => undefined} onClose={closeRefViewer} />
      <LinkedFrom token={token} class="kit-ref-viewer-linked" />
    </div>
  );
}

function ViewerFooter({ request }: { readonly request: ViewerRequest }) {
  const item = withOpenedTitle(request.item);
  const def = kindDefNow(item.kind);
  const section = sectionName(item.kind);
  return (
    <>
      <IconButton
        icon="copy"
        label={t('core.refs.copy')}
        onClick={async () => {
          await copyReference(item, item.title);
          toast({ message: t('core.refs.copied'), tone: 'success', timeoutMs: 2000 });
        }}
      />
      <span class="flex-1" />
      {def && item.state === 'ok' && item.canOpen ? (
        <a class="btn btn-primary btn-sm kit-ref-goto" href={def.href(item)} onClick={() => closeRefViewer()}>
          {section ? t('core.refs.goTo', { section }) : t('core.refs.open')}
          <Icon name="arrow-right" size={14} />
        </a>
      ) : null}
    </>
  );
}

/** The one large viewer on the page. */
export function RefViewerHost() {
  const request = viewerState.value;
  const wrap = useRef<HTMLDivElement>(null);
  // The last one stays drawn while it closes.
  const last = useRef<ViewerRequest | null>(request);
  if (request) last.current = request;
  const shown = last.current;
  useLayoutEffect(() => {
    bindViewerBox(() => wrap.current?.querySelector<HTMLElement>('.kit-dialog-box') ?? null);
    return () => bindViewerBox(null);
  }, []);
  useLayoutEffect(() => {
    if (!request) return;
    if (request.transition) nameForTransition(wrap.current?.querySelector('.kit-dialog-box') ?? null, true);
    viewerDrawn(request.id);
  }, [request?.id]);
  if (!shown) return null;
  const def = kindDefNow(shown.item.kind);
  return (
    <div ref={wrap} class="contents">
      <Dialog
        key={shown.id}
        open={request?.id === shown.id}
        onClose={closeRefViewer}
        onClosed={() => {
          if (last.current?.id === shown.id && !viewerState.peek()) last.current = null;
          viewerClosed();
        }}
        title={shown.item.title || shown.item.name}
        description={kindName(shown.item.kind, def)}
        size="full"
        class="kit-ref-viewer"
        footer={<ViewerFooter request={shown} />}
      >
        <ViewerBody request={shown} />
      </Dialog>
    </div>
  );
}
