// The link in the confirmation email: the guest presses Confirm (a click, so
// mail scanners that open links don't confirm for them).
import { useEffect, useState } from 'preact/hooks';
import type { BookingGuestView } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import * as api from './api';
import { Booked, Summary } from './Booked';
import { explain } from './errors';
import { Loading, LoadFailed } from './parts';
import { guestZone, isZone } from './zones';

function BookAgain({ view }: Readonly<{ view: BookingGuestView }>) {
  return (
    <a class="bk-link" href={view.page.url}>
      {t('public-booking.manage.bookAgain', { host: view.host.name })}
    </a>
  );
}

/** Before confirming: the booking, and Confirm (or why it can't be). */
function Pending({ view, zone, token, onDone }: Readonly<{ view: BookingGuestView; zone: string; token: string; onDone: (view: BookingGuestView) => void }>) {
  const [failure, setFailure] = useState<string | null>(null);
  const open = view.state === 'unconfirmed' || view.state === 'requested' || view.state === 'confirmed';
  const confirm = async () => {
    setFailure(null);
    try {
      onDone(await api.confirm(token));
    } catch (problem) {
      setFailure(explain(problem, view.host.name).message);
      throw problem;
    }
  };
  if (!open) {
    return (
      <>
        <h2 class="bk-step-title">{t('public-booking.confirm.closed')}</h2>
        <Summary view={view} zone={zone} />
        <p>
          {view.state === 'cancelled' ? t('public-booking.confirm.cancelled') : t('public-booking.confirm.expired')} <BookAgain view={view} />
        </p>
      </>
    );
  }
  return (
    <>
      <h2 class="bk-step-title">{t('public-booking.confirm.title')}</h2>
      <Summary view={view} zone={zone} />
      {failure ? (
        <>
          <p class="bk-message bk-message-error" role="alert">
            <Icon name="circle-alert" size={18} />
            <span>{failure}</span>
          </p>
          <p>
            <BookAgain view={view} />
          </p>
        </>
      ) : null}
      <Button variant="primary" size="lg" icon="check" onClick={confirm}>
        {view.state === 'unconfirmed' ? t('public-booking.confirm.button') : t('public-booking.confirm.show')}
      </Button>
    </>
  );
}

export function ConfirmView({ token }: Readonly<{ token: string }>) {
  const [view, setView] = useState<BookingGuestView | null>(null);
  const [done, setDone] = useState<BookingGuestView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    api.getConfirm(token).then(
      (reply) => {
        if (!live) return;
        setView(reply);
        document.title = t('public-booking.docTitleConfirm', { title: reply.title, host: reply.host.name });
      },
      (problem: unknown) => {
        if (live) setError(problem);
      },
    );
    return () => {
      live = false;
    };
  }, [token, attempt]);

  if (error) return <LoadFailed error={error} onRetry={() => setAttempt((count) => count + 1)} />;
  if (!view) return <Loading />;
  const zone = isZone(view.timeZone) ? view.timeZone : guestZone();
  return (
    <div class="bk-card bk-confirm">
      <header class="bk-intro">
        <p class="bk-host">{view.host.name}</p>
        <h1 class="bk-title">{view.title}</h1>
      </header>
      <div class="bk-main">
        {done ? <Booked view={done} zone={zone} heading={done.state === 'confirmed' ? t('public-booking.confirm.done') : undefined} /> : <Pending view={view} zone={zone} token={token} onDone={setDone} />}
      </div>
    </div>
  );
}
