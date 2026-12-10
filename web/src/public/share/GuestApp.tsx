// The shared-link pages: /shared/<id> (the files), /shared/<id>/verify (the
// access code) and, for people not signed in, /p2p (send or receive files
// directly). P2P loads only on /p2p.
import { useEffect, useState } from 'preact/hooks';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import { loginUrl } from './api';
import type { GuestBoot } from './boot';
import type { P2PView } from './p2p/P2PView';
import type { P2PSession } from './p2p/session';
import { ListView } from './ListView';
import { NoticeView } from './NoticeView';
import { VerifyView } from './VerifyView';

interface Loaded {
  readonly View: typeof P2PView;
  readonly session: P2PSession;
}

function P2PPage({ room, roomError }: Readonly<{ room: string | null; roomError: string | null }>) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  useEffect(() => {
    let live = true;
    let made: P2PSession | null = null;
    void Promise.all([import('./p2p/P2PView'), import('./p2p/session')]).then(([view, engine]) => {
      if (!live) return;
      made = new engine.P2PSession({ room: roomError ? null : room });
      setLoaded({ View: view.P2PView, session: made });
    });
    return () => {
      live = false;
      made?.close();
    };
  }, []);
  const next = room ? `/p2p?room=${encodeURIComponent(room)}` : '/p2p';
  return (
    <article class="share-guest-p2p" aria-labelledby="share-guest-title">
      <h1 id="share-guest-title" class="share-guest-title">
        {t(room ? 'public-share.p2p.receiveTitle' : 'public-share.p2p.title')}
      </h1>
      {loaded ? (
        <loaded.View session={loaded.session} roomError={roomError} loginHref={loginUrl(next)} />
      ) : (
        <div class="share-guest-center">
          <Spinner label={t('public-share.loading')} />
        </div>
      )}
      <p class="share-muted share-guest-signin">
        <a href={loginUrl(next)}>{t('public-share.p2p.haveAccount')}</a>
      </p>
    </article>
  );
}

export function GuestApp({ boot }: Readonly<{ boot: GuestBoot }>) {
  let body;
  switch (boot.view) {
    case 'list':
      body = boot.share ? <ListView share={boot.share} /> : <NoticeView kind="missing" sid={boot.sid} />;
      break;
    case 'verify':
      body = <VerifyView sid={boot.sid} />;
      break;
    case 'p2p':
      body = <P2PPage room={boot.room} roomError={boot.roomError} />;
      break;
    default:
      body = <NoticeView kind={boot.view} sid={boot.sid} />;
  }
  return (
    <div class="share-guest">
      <header class="share-guest-bar">
        <a class="share-guest-brand" href="/">
          {t('public-share.brand')}
        </a>
      </header>
      <main class="share-guest-main">{body}</main>
    </div>
  );
}
