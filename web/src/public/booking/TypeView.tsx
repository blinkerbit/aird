// Booking one meeting type: pick a day and a time, give your details, done.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { BookingGuestView, BookingPublicType } from '@contracts/wire.generated';
import { Icon } from '@kit/icons';
import { formatDuration } from '@lib/time';
import { t } from '@lib/i18n';
import * as api from './api';
import { Booked } from './Booked';
import { DetailsForm } from './DetailsForm';
import { LOCATION_ICON, LOCATION_KEY } from './format';
import { Loading, LoadFailed } from './parts';
import { SlotPicker } from './SlotPicker';
import { guestZone } from './zones';

type Step = { readonly name: 'pick' } | { readonly name: 'details'; readonly start: string } | { readonly name: 'done'; readonly view: BookingGuestView };

function TypeIntro({ info, home }: Readonly<{ info: BookingPublicType; home: boolean }>) {
  const { kind } = info.location;
  return (
    <header class="bk-intro">
      <p class="bk-host">
        {home ? (
          <a class="bk-link" href={`/book/${info.page.slug}`}>
            {info.host.name}
          </a>
        ) : (
          info.host.name
        )}
      </p>
      <h1 class="bk-title">{info.title}</h1>
      <ul class="bk-facts">
        <li>
          <Icon name="clock" size={16} />
          {formatDuration(info.durationMinutes)}
        </li>
        <li>
          <Icon name={LOCATION_ICON[kind]} size={16} />
          {t(LOCATION_KEY[kind])}
        </li>
        {info.requireApproval ? (
          <li>
            <Icon name="check" size={16} />
            {t('public-booking.facts.approval', { host: info.host.name })}
          </li>
        ) : null}
      </ul>
      {info.description ? <p class="bk-description">{info.description}</p> : null}
    </header>
  );
}

/** *home*: link the host's name back to the page (off when the page has only this meeting). */
export function TypeView({ page, type, home = true }: Readonly<{ page: string; type: string; home?: boolean }>) {
  const [info, setInfo] = useState<BookingPublicType | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [zone, setZone] = useState(guestZone);
  const [step, setStep] = useState<Step>({ name: 'pick' });
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const main = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    api.getType(page, type).then(
      (reply) => {
        if (!live) return;
        setInfo(reply);
        document.title = t('public-booking.docTitle', { title: reply.title, host: reply.host.name });
      },
      (failure: unknown) => {
        if (live) setError(failure);
      },
    );
    return () => {
      live = false;
    };
  }, [page, type, attempt]);

  // Each step starts at its heading, for keyboards and screen readers.
  useLayoutEffect(() => {
    if (step.name === 'pick' && !notice) return;
    main.current?.querySelector<HTMLElement>(step.name === 'done' ? '#bk-done-title' : 'h2')?.focus({ preventScroll: false });
  }, [step.name]);

  if (error) return <LoadFailed error={error} onRetry={() => setAttempt((count) => count + 1)} />;
  if (!info) return <Loading />;

  const end = (start: string) => new Date(Date.parse(start) + info.durationMinutes * 60_000).toISOString();
  return (
    <div class="bk-card bk-type">
      <TypeIntro info={info} home={home} />
      <div ref={main} class="bk-main">
        {step.name === 'pick' ? (
          <>
            {notice ? (
              <p class="bk-message bk-message-warn" role="alert">
                <Icon name="info" size={18} />
                <span>{notice}</span>
              </p>
            ) : null}
            <SlotPicker
              zone={zone}
              onZone={setZone}
              load={(range) => api.getSlots(page, type, range)}
              horizonDays={info.horizonDays}
              generation={generation}
              selected={chosen}
              host={info.host.name}
              onPick={(start) => {
                setNotice(null);
                setChosen(start);
                setStep({ name: 'details', start });
              }}
            />
          </>
        ) : null}
        {step.name === 'details' ? (
          <DetailsForm
            info={info}
            page={page}
            type={type}
            start={step.start}
            end={end(step.start)}
            zone={zone}
            onBack={() => setStep({ name: 'pick' })}
            onBooked={(view) => setStep({ name: 'done', view })}
            onTaken={(message) => {
              setNotice(message);
              setChosen(null);
              setGeneration((count) => count + 1);
              setStep({ name: 'pick' });
            }}
          />
        ) : null}
        {step.name === 'done' ? <Booked view={step.view} zone={zone} /> : null}
      </div>
    </div>
  );
}
