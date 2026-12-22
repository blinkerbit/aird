// A meeting's own link (/meet/<name>), for people signed in: what it is, who
// organised it, whether its link works, and Join. Guests keep the server's page.
import type { JSX } from 'preact';
import { useId } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { isEngineError } from '@engine';
import { t } from '@shell';
import type { Meeting } from './data/api';
import { meetingHref, meetingStatus, whenLine } from './data/format';
import { JoinNotice, StatusChip, VisibilityChip } from './ui/bits';
import { MeetE2EEBadge } from './ui/e2ee';
import { errorReason } from './ui/errors';
import { useMeName, useMeetingBySlug, useNow } from './ui/hooks';
import { useJoin } from './ui/useJoin';

function BackToMeet() {
  return (
    <a class="btn btn-ghost btn-sm" href="/meet">
      <Icon name="arrow-left" size={18} />
      {t('meet.backToMeet')}
    </a>
  );
}

function JoinCard({ meeting, me, now, onStale }: Readonly<{ meeting: Meeting; me: string; now: number; onStale: () => void }>) {
  const headingId = useId();
  const status = meetingStatus(meeting, now);
  const title = meeting.title || t('meet.untitled');
  const join = useJoin(meeting, title, me, onStale);
  const mine = meeting.organizer !== '' && meeting.organizer === me;
  return (
    <section class="meet-join" aria-labelledby={headingId}>
      <div class="meet-join-card">
        <p class="meet-join-eyebrow">
          <Icon name="video" size={16} />
          {t('meet.title')}
        </p>
        <h1 id={headingId} class="meet-join-title">
          {title}
        </h1>
        <div class="meet-chips">
          <StatusChip status={status} />
          <VisibilityChip visibility={meeting.visibility} />
          <MeetE2EEBadge meeting={meeting} />
        </div>
        <p class="meet-detail-meta">
          {mine ? t('meet.byYou') : t('meet.byName', { name: meeting.organizer })}
          <span aria-hidden="true">{' · '}</span>
          {whenLine(meeting, now)}
        </p>
        <p class="text-sm">{status === 'past' ? t('meet.joinOver') : t('meet.joinIntro')}</p>
        <div class="meet-join-actions">
          {status === 'past' ? null : (
            <Button variant="primary" size="lg" icon="video" onClick={join.join}>
              {t('meet.join')}
            </Button>
          )}
          <a class="btn kit-btn kit-btn-secondary" href={meetingHref(meeting.id)}>
            {t('meet.details')}
          </a>
        </div>
        {join.problem ? <JoinNotice problem={join.problem} onRetry={join.join} onDismiss={join.dismiss} organiser={mine} /> : null}
        <BackToMeet />
      </div>
    </section>
  );
}

export default function JoinScreen({ params }: Readonly<RouteProps>) {
  const slug = params['slug'] ?? '';
  const me = useMeName();
  const now = useNow();
  const found = useMeetingBySlug(slug);
  const { meeting } = found;

  if (meeting) return <JoinCard meeting={meeting} me={me} now={now} onStale={() => void found.reload()} />;
  // The server answers 403 (or 404) for a name that is unknown or not this person's to see.
  const missing = isEngineError(found.error) && (found.error.code === 'forbidden' || found.error.code === 'not_found');
  let body: JSX.Element;
  if (found.status === 'loading') {
    body = (
      <div aria-busy="true">
        <p class="sr-only" role="status">
          {t('meet.loadingOne')}
        </p>
        <Skeleton lines={3} />
      </div>
    );
  } else if (found.status === 'error' && !missing) {
    body = <ErrorState title={t('meet.detailFailed')} body={errorReason(found.error)} onRetry={found.reload} />;
  } else {
    body = <EmptyState icon="circle-help" title={t('meet.missing')} body={t('meet.missingLinkBody')} action={<BackToMeet />} />;
  }
  return (
    <section class="meet-join" aria-label={t('meet.title')}>
      <div class="meet-join-card">
        <h1 class="sr-only">{t('meet.title')}</h1>
        {body}
      </div>
    </section>
  );
}
