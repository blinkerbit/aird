// A host's booking page: who they are and the meetings you can book. With just
// one meeting it opens straight on that meeting's times, as Calendly does.
import { useEffect, useState } from 'preact/hooks';
import type { BookingPublicPage } from '@contracts/wire.generated';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { formatDuration } from '@lib/time';
import * as api from './api';
import { LOCATION_ICON, LOCATION_KEY } from './format';
import { Loading, LoadFailed } from './parts';
import { TypeView } from './TypeView';

export function PageView({ page }: Readonly<{ page: string }>) {
  const [info, setInfo] = useState<BookingPublicPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    api.getPage(page).then(
      (reply) => {
        if (!live) return;
        setInfo(reply);
        document.title = t('public-booking.docTitlePage', { title: reply.title, host: reply.host.name });
      },
      (failure: unknown) => {
        if (live) setError(failure);
      },
    );
    return () => {
      live = false;
    };
  }, [page, attempt]);

  if (error) return <LoadFailed error={error} onRetry={() => setAttempt((count) => count + 1)} />;
  if (!info) return <Loading />;
  const [only] = info.types;
  if (only && info.types.length === 1) return <TypeView page={page} type={only.slug} home={false} />;
  return (
    <div class="bk-card bk-page">
      <header class="bk-intro">
        <p class="bk-host">{info.host.name}</p>
        <h1 class="bk-title">{info.title}</h1>
        {info.description ? <p class="bk-description">{info.description}</p> : null}
      </header>
      <section class="bk-main" aria-labelledby="bk-types-title">
        <h2 id="bk-types-title" class="bk-step-title">
          {info.types.length ? t('public-booking.page.pick') : t('public-booking.page.noneTitle')}
        </h2>
        {info.types.length ? (
          <ul class="bk-type-list">
            {info.types.map((item) => (
              <li key={item.slug}>
                <a class="bk-type-link" href={item.url}>
                  <span class="bk-type-name">{item.title}</span>
                  <span class="bk-facts">
                    <span>
                      <Icon name="clock" size={16} />
                      {formatDuration(item.durationMinutes)}
                    </span>
                    <span>
                      <Icon name={LOCATION_ICON[item.location.kind]} size={16} />
                      {t(LOCATION_KEY[item.location.kind])}
                    </span>
                  </span>
                  {item.description ? <span class="bk-type-description">{item.description}</span> : null}
                  <Icon name="chevron-right" size={20} class="bk-type-go" />
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p class="bk-message">{t('public-booking.page.none', { host: info.host.name })}</p>
        )}
      </section>
    </div>
  );
}
