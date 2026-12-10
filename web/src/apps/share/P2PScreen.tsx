// /p2p signed in: send files straight to another browser, or receive them.
// The session outlives the screen while it is in a room, so you can look
// around the app while someone receives (a reload or closing the tab still
// ends it; the browser asks first, and the shell holds its own automatic
// reloads and app updates until it is over).
import { useEffect, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { navigate, registerBusy, t } from '@shell';
import { P2PView } from '../../public/share/p2p/P2PView';
import { P2PSession } from '../../public/share/p2p/session';
import { p2pAccess } from './api';
import { registerShareIcons } from './icons';

let kept: P2PSession | null = null;
let unhold: (() => void) | null = null;

function keep(session: P2PSession): P2PSession {
  unhold?.();
  kept = session;
  // Waiting in a room, linking or sending: a reload would cut it off.
  unhold = registerBusy(() => !session.isClosed && session.busy());
  return session;
}

function forget(): void {
  unhold?.();
  unhold = null;
  kept = null;
}

export interface Pick {
  readonly session: P2PSession | null;
  /** Already in another room: say so instead of dropping it. */
  readonly busyElsewhere: boolean;
}

/** The session to show: the one still going, or a new one (joining `room` if given). */
export function sessionFor(room: string | null, make: (room: string | null) => P2PSession = (one) => new P2PSession({ room: one })): Pick {
  if (kept && !kept.isClosed) {
    const current = kept.roomId.value;
    if (room && current && current !== room) return { session: null, busyElsewhere: true };
    if (room && !current) kept.join(room);
    return { session: kept, busyElsewhere: false };
  }
  return { session: keep(make(room)), busyElsewhere: false };
}

/** Let the session go when nothing is happening in it. */
export function release(session: P2PSession): void {
  if (session.roomId.value || session.transfer.value) return;
  session.close();
  if (kept === session) forget();
}

/** Stop the session that is going (to open another link). */
export function stopKept(): void {
  kept?.close();
  forget();
}

type Access = 'checking' | 'ok' | 'disabled' | 'forbidden' | 'failed';

export default function P2PScreen({ query }: Readonly<RouteProps>) {
  registerShareIcons();
  const room = query.room && /^[\w-]{8,200}$/.test(query.room) ? query.room : null;
  const [access, setAccess] = useState<Access>('checking');
  const [session, setSession] = useState<P2PSession | null>(null);
  const [elsewhere, setElsewhere] = useState(false);
  const [round, setRound] = useState(0);
  const check = () => {
    setAccess('checking');
    p2pAccess(room ?? undefined).then(
      () => setAccess('ok'),
      (error: unknown) => {
        if (isEngineError(error, 'not_found')) setAccess('disabled');
        else if (isEngineError(error, 'forbidden')) setAccess('forbidden');
        else setAccess('failed');
      },
    );
  };
  useEffect(check, [room]);
  useEffect(() => {
    if (access !== 'ok') return;
    const picked = sessionFor(room);
    setElsewhere(picked.busyElsewhere);
    setSession(picked.session);
    const shown = picked.session;
    return () => {
      if (shown) release(shown);
    };
  }, [access, room, round]);

  let body;
  if (access === 'checking') body = <Spinner label={t('share.loading')} />;
  else if (access === 'disabled') body = <EmptyState icon="ban" title={t('share.p2p.disabledTitle')} body={t('share.p2p.disabledBody')} />;
  else if (access === 'forbidden') body = <EmptyState icon="lock" title={t('share.p2p.forbiddenTitle')} body={t('share.p2p.forbiddenBody')} />;
  else if (access === 'failed') body = <ErrorState title={t('share.p2p.failed')} onRetry={check} />;
  else if (elsewhere)
    body = (
      <EmptyState
        icon="send"
        title={t('share.p2p.busyTitle')}
        body={t('share.p2p.busyBody')}
        action={
          <div class="share-p2p-actions">
            <Button variant="secondary" onClick={() => navigate('/p2p')}>
              {t('share.p2p.busyBack')}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                stopKept();
                setRound(round + 1);
              }}
            >
              {t('share.p2p.busyStop')}
            </Button>
          </div>
        }
      />
    );
  else if (session) body = <P2PView session={session} />;
  return (
    <section class="share-screen share-p2p-screen" aria-labelledby="share-p2p-title">
      <header class="share-header">
        <h1 id="share-p2p-title" class="share-title">
          {t(room ? 'public-share.p2p.receiveTitle' : 'public-share.p2p.title')}
        </h1>
        <div class="share-header-actions">
          <Button variant="ghost" size="sm" icon="arrow-left" onClick={() => navigate('/share')}>
            {t('share.p2p.back')}
          </Button>
        </div>
      </header>
      <div class="share-p2p-body">{body}</div>
    </section>
  );
}
