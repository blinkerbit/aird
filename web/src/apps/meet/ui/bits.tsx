// Small pieces both Meet screens use: the status and visibility chips, and
// the notice that explains why joining failed.
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import type { Visibility } from '../data/api';
import type { MeetingStatus } from '../data/format';
import type { JoinProblem } from '../data/join';
import { canRetry } from '../data/join';

const STATUS_LABEL = { live: 'meet.status.live', ended: 'meet.status.ended', expired: 'meet.status.expired' } as const;

export function StatusChip({ status }: Readonly<{ status: MeetingStatus }>) {
  return (
    <Chip
      label={t(STATUS_LABEL[status])}
      color={status === 'live' ? 'green' : 'neutral'}
      size="sm"
      class={status === 'live' ? 'meet-live' : 'meet-over'}
    />
  );
}

export function VisibilityChip({ visibility }: Readonly<{ visibility: Visibility }>) {
  const open = visibility === 'public';
  return (
    <Chip
      label={t(open ? 'meet.visibility.public' : 'meet.visibility.private')}
      icon={open ? 'globe' : 'lock'}
      size="sm"
      title={t(open ? 'meet.visibility.publicHint' : 'meet.visibility.privateHint')}
    />
  );
}

const PROBLEM = {
  'not-set-up': ['meet.join.notSetUp', 'meet.join.notSetUpBody'],
  unavailable: ['meet.join.unavailable', 'meet.join.unavailableBody'],
  forbidden: ['meet.join.forbidden', 'meet.join.forbiddenBody'],
  'view-only': ['meet.join.viewOnly', 'meet.join.viewOnlyBody'],
  ended: ['meet.join.ended', 'meet.join.endedBody'],
  gone: ['meet.join.gone', 'meet.join.goneBody'],
  busy: ['meet.join.busy', 'meet.join.busyBody'],
  offline: ['meet.join.offline', 'meet.join.offlineBody'],
  other: ['meet.join.failed', 'meet.join.failedBody'],
} as const satisfies Record<JoinProblem, readonly [`meet.${string}`, `meet.${string}`]>;

/** Why joining didn't work, and what to do; Try again when that might help. */
export function JoinNotice({ problem, onRetry, onDismiss }: Readonly<{ problem: JoinProblem; onRetry: () => unknown; onDismiss: () => void }>) {
  const [title, body] = PROBLEM[problem];
  const warning = problem === 'not-set-up' || problem === 'busy';
  return (
    <div role="alert" class="meet-notice" data-tone={warning ? 'warning' : 'error'}>
      <Icon name={warning ? 'warning' : 'circle-alert'} size={20} class="meet-notice-icon" />
      <div class="meet-notice-text">
        <p class="font-medium">{t(title)}</p>
        <p class="text-sm text-fg-muted">{t(body)}</p>
        {canRetry(problem) ? (
          <Button size="sm" variant="soft" icon="refresh" class="mt-2" onClick={onRetry}>
            {t('core.action.retry')}
          </Button>
        ) : null}
      </div>
      <IconButton size="xs" icon="x" label={t('core.action.close')} onClick={onDismiss} />
    </div>
  );
}
