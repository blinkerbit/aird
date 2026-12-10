// The composer's code loads when it's first needed (and ahead of that once Mail
// is idle), so opening Mail doesn't wait for it. ComposeHost is what Mail
// always keeps around the composer: the bar of drafts put aside, the outbox
// sending what waited for a connection, and something shared from another app
// opening as a new message.
import { useEffect, useState } from 'preact/hooks';
import { useEngineStatus } from '@engine';
import { Button } from '@kit/button';
import { useBreakpoint } from '@kit/layout';
import { ErrorState, Spinner } from '@kit/states';
import { t } from '@shell';
import { sharedCompose } from '../state/compose-route';
import { go, type MailRoute } from '../state/route';
import type * as ComposerCode from './Composer';
import type { ComposerProps } from './Composer';
import { flushPending, pendingSends } from './outbox';
import { DraftBar } from './Windows';

type ComposerModule = typeof ComposerCode;

let loaded: ComposerModule | null = null;
let loading: Promise<ComposerModule> | null = null;

/** Load the composer's code: once, and again after a failed try (offline, say). */
export function preloadComposer(): Promise<ComposerModule> {
  if (loading) return loading;
  const started = import('./Composer');
  loading = started;
  started.then(
    (module) => {
      loaded = module;
    },
    () => {
      if (loading === started) loading = null;
    },
  );
  return started;
}

/** The composer, once its code is here; a spinner until then, and Try again if it couldn't load. */
export function ComposerSlot(props: Readonly<ComposerProps>) {
  const [module, setModule] = useState<ComposerModule | null>(loaded);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    preloadComposer().then(setModule, () => setFailed(true));
  };
  useEffect(() => {
    if (!module) load();
  }, []);
  if (module) return <module.Composer {...props} />;
  return (
    <section class="mail-composer" aria-label={t('mail.compose.loading')} aria-busy={!failed}>
      {failed ? (
        <ErrorState title={t('mail.compose.codeFailed')} body={t('mail.compose.codeFailedHint')} onRetry={load} />
      ) : (
        <div class="p-6">
          <Spinner label={t('mail.compose.loading')} />
        </div>
      )}
      <footer class="mail-composer-foot">
        <span class="flex-1" />
        <Button variant="ghost" onClick={props.onClose}>
          {t('mail.compose.close')}
        </Button>
      </footer>
    </section>
  );
}

/** Load the composer once Mail has nothing else to do. */
function usePreload(): void {
  useEffect(() => {
    const load = () => void preloadComposer().catch(() => undefined);
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(load, { timeout: 10_000 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(load, 3000);
    return () => clearTimeout(timer);
  }, []);
}

export interface ComposeHostProps {
  readonly route: MailRoute;
  /** The page's query: something shared from another app arrives as ?share_title=…&share_text=…&share_url=… */
  readonly query: Readonly<Record<string, string>>;
}

export function ComposeHost({ route, query }: Readonly<ComposeHostProps>) {
  const phone = useBreakpoint() === 'phone';
  const status = useEngineStatus();
  const waiting = pendingSends.value.length;
  const shared = sharedCompose(query);
  usePreload();

  // Shared from another app (a phone's share sheet): a new message with it, the share gone from the address.
  useEffect(() => {
    if (shared) go(route, { compose: shared }, { replace: true });
  }, [shared]);

  // Written without a connection: sent once it's back and their drafts have reached the server.
  useEffect(() => {
    if (status.online && waiting) void flushPending();
  }, [status.online, status.pending, waiting]);

  // The bar waits while a composer is open (or, on a phone, a message): it would cover their buttons.
  if (route.solo || route.compose || (phone && route.email)) return null;
  return <DraftBar route={route} />;
}
