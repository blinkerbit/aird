// Small pieces both Meet screens use: the status and visibility chips, and
// the notice that explains why joining failed.
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import type { Visibility } from '../data/api';
import type { MeetingStatus } from '../data/format';
import type { JoinProblem } from '../data/join';
import { canRetry } from '../data/join';

const STATUS_CHIP = {
  in_call: { label: 'meet.status.in_call', color: 'green', class: 'meet-live' },
  upcoming: { label: 'meet.status.upcoming', color: 'blue', class: 'meet-upcoming' },
  ready: { label: 'meet.status.ready', color: 'teal', class: 'meet-ready' },
  past: { label: 'meet.status.past', color: 'neutral', class: 'meet-over' },
} as const satisfies Record<MeetingStatus, { label: `meet.${string}`; color: TagColor; class: string }>;

export function StatusChip({ status }: Readonly<{ status: MeetingStatus }>) {
  const chip = STATUS_CHIP[status];
  return <Chip label={t(chip.label)} color={chip.color} size="sm" class={chip.class} />;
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
  'e2ee-no-key': ['meet.join.e2eeNoKey', 'meet.join.e2eeNoKeyBody'],
  'e2ee-browser': ['meet.join.e2eeBrowser', 'meet.join.e2eeBrowserBody'],
  'e2ee-old-link': ['meet.join.e2eeOldLink', 'meet.join.e2eeOldLinkBody'],
  'e2ee-downgrade': ['meet.join.e2eeDowngrade', 'meet.join.e2eeDowngradeBody'],
  offline: ['meet.join.offline', 'meet.join.offlineBody'],
  other: ['meet.join.failed', 'meet.join.failedBody'],
} as const satisfies Record<JoinProblem, readonly [`meet.${string}`, `meet.${string}`]>;

/** End to end without a working key here: the organiser is pointed to "Copy link with call key" (docs/build-notes/e2ee-built-H.md). */
const KEY_PROBLEMS: ReadonlySet<JoinProblem> = new Set(['e2ee-no-key', 'e2ee-old-link']);

/** Why joining didn't work, and what to do; Try again when that might help. `organiser`: the viewer organised it. */
export function JoinNotice({
  problem,
  onRetry,
  onDismiss,
  organiser = false,
}: Readonly<{ problem: JoinProblem; onRetry: () => unknown; onDismiss: () => void; organiser?: boolean }>) {
  const [title, body] = PROBLEM[problem];
  const warning = problem === 'not-set-up' || problem === 'busy';
  return (
    <div role="alert" class="meet-notice" data-tone={warning ? 'warning' : 'error'}>
      <Icon name={warning ? 'warning' : 'circle-alert'} size={20} class="meet-notice-icon" />
      <div class="meet-notice-text">
        <p class="font-medium">{t(title)}</p>
        <p class="text-sm text-fg-muted">{t(body)}</p>
        {organiser && KEY_PROBLEMS.has(problem) ? <p class="text-sm text-fg-muted">{t('meet.join.e2eeOrganiser')}</p> : null}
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
