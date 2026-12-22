// The keys section's one route, /keys/<page>: 'setup' (the guide), 'approve'
// (this device), 'kit' (a new recovery kit) and 'admin-key' (the site's admin
// recovery kit, from Admin → Security). It loads lib/e2ee (the shell
// has usually started it already) and waits for its first state. Anything
// else goes to Profile → Security, where the rest of it lives.
import { useEffect, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { registerE2EEIcons } from '@kit/e2ee/icons';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { navigate, t, useMe } from '@shell';
import { AdminKeyPage } from './AdminKeyPage';
import { ApprovePage } from './approve/ApprovePage';
import { KeysFrame } from './frame';
import { NewKitPage } from './NewKitPage';
import { SetupGuide } from './setup/SetupGuide';

registerE2EEIcons();

const PAGES = new Set(['setup', 'approve', 'kit', 'admin-key']);
/** How long to wait for lib/e2ee's first state before offering to try again. */
export const START_WAIT_MS = 10_000;

export default function KeysScreen({ params, query }: Readonly<RouteProps>) {
  const who = useMe();
  const page = params.page ?? '';
  const on = who ? who.flags['e2ee'] === true : null;
  const [lib, setLib] = useState<E2EELib | null>(null);
  const [failed, setFailed] = useState(false);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    // Only while the address is still ours: the tiled workspace can render this screen once more with the
    // next section's params (shell/workspace-view.tsx), and a redirect then would steal that navigation.
    if (!PAGES.has(page) && globalThis.location.pathname.startsWith('/keys')) navigate('/profile/security', { replace: true });
  }, [page]);

  const load = () => {
    setFailed(false);
    loadE2EE().then((loaded) => setLib(() => loaded), () => setFailed(true));
  };
  useEffect(() => {
    if (on) load();
  }, [on]);

  const state = lib?.e2ee.state.value ?? 'disabled';
  useEffect(() => {
    if (!lib || state !== 'disabled') return;
    const timer = setTimeout(() => setSlow(true), START_WAIT_MS);
    return () => clearTimeout(timer);
  }, [lib, state]);

  if (!PAGES.has(page)) return null;
  if (on === false) {
    return (
      <section class="keys-screen">
        <EmptyState icon="lock" title={t('keys.unavailable.title')} body={t('keys.unavailable.body')} />
      </section>
    );
  }
  if (failed) return <ErrorState title={t('keys.loadFailed')} onRetry={load} />;
  if (!lib || state === 'disabled') {
    if (slow && lib) {
      return (
        <KeysFrame
          title={t('keys.slow.title')}
          lead={<p>{t('keys.slow.lead')}</p>}
          actions={
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => {
                setSlow(false);
                return lib.startE2EE();
              }}
            >
              {t('keys.slow.retry')}
            </Button>
          }
        />
      );
    }
    return (
      <KeysFrame title={t('keys.title')}>
        <Skeleton lines={5} />
      </KeysFrame>
    );
  }

  if (page === 'approve') return <ApprovePage lib={lib} />;
  if (page === 'kit') return <NewKitPage lib={lib} />;
  if (page === 'admin-key') return <AdminKeyPage lib={lib} renew={query.new === '1'} />;
  return <SetupGuide lib={lib} required={query.required === '1' || lib.e2ee.me.value?.require === true} />;
}
