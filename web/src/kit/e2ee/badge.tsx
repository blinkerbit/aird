// Whether a place (a chat, a list, a poll) is end-to-end, as a small badge:
// "End-to-end", "Not end-to-end yet: waiting for Ana, Ben", "Public: not
// end-to-end". Sections pass their space's status signal (SpaceHandle.status
// from lib/e2ee) and the badge follows it. Hover or focus says what it means.
// For a managed account (/api/me flags.e2eeManaged, as handed to lib/e2ee's
// config at page start) the "on" explanation says nothing about "only the
// people here" (docs/e2ee-admin-recovery.md §7).
import type { ReadonlySignal } from '@preact/signals';
import type { IconName } from '@contracts/ui';
import { e2eeFlags } from '@lib/e2ee/config';
import type { SpaceStatus } from '@lib/e2ee/types';
import { t } from '@lib/i18n';
import { Button } from '../button';
import { cx } from '../cx';
import { Icon } from '../icons';
import { Tooltip } from '../tooltip';

export type BadgeTone = 'on' | 'waiting' | 'off' | 'public' | 'problem';

export interface E2EEBadgeProps {
  /** The space's status; a signal (SpaceHandle.status) keeps the badge current. */
  status?: ReadonlySignal<SpaceStatus> | SpaceStatus | null;
  /** A public item (anyone in the organisation can open it): never end-to-end. */
  public?: boolean;
  /** Names for usernames in `waiting`; the username when left out. */
  nameOf?: (user: string) => string;
  /** On public items: "Make private and encrypt", one tap. */
  onMakePrivate?: () => unknown;
  /** Only the icon, with the words in the tooltip (tight rows). */
  compact?: boolean;
  class?: string;
}

/** At most this many names, then "and 3 more". */
const NAMES = 3;

function isSignal(value: E2EEBadgeProps['status']): value is ReadonlySignal<SpaceStatus> {
  return !!value && typeof value === 'object' && 'peek' in value;
}

/** "Ana, Ben and 2 more". */
export function waitingNames(users: readonly string[], nameOf: (user: string) => string = (user) => user): string {
  const names = users.slice(0, NAMES).map(nameOf);
  if (users.length <= NAMES) return names.join(', ');
  return t('keys.badge.andMore', { names: names.join(', '), count: users.length - NAMES });
}

/** Whether the signed-in account is managed (its admin can recover it): /api/me's flags as lib/e2ee was configured with. */
export function managedAccount(): boolean {
  return e2eeFlags()?.['e2eeManaged'] === true;
}

/** The tone, words and explanation for a status. */
export function describeStatus(
  status: SpaceStatus | null | undefined,
  isPublic: boolean,
  nameOf?: (user: string) => string,
  managed = managedAccount(),
): { tone: BadgeTone; icon: IconName; label: string; detail: string } {
  if (isPublic) return { tone: 'public', icon: 'globe', label: t('keys.badge.public'), detail: t('keys.badge.publicDetail') };
  if (status?.error === 'key_change') return { tone: 'problem', icon: 'shield-alert', label: t('keys.badge.keyChange'), detail: t('keys.badge.keyChangeDetail') };
  if (status?.error === 'not_member') return { tone: 'problem', icon: 'shield-alert', label: t('keys.error.not_member'), detail: t('keys.badge.notMemberDetail') };
  if (status?.error === 'no_key') return { tone: 'waiting', icon: 'clock', label: t('keys.error.no_key'), detail: t('keys.badge.noKeyDetail') };
  if (status?.e2e) return { tone: 'on', icon: 'lock', label: t('keys.badge.on'), detail: t(managed ? 'keys.badge.onDetailManaged' : 'keys.badge.onDetail') };
  if (status?.waiting.length) {
    const names = waitingNames(status.waiting, nameOf);
    return { tone: 'waiting', icon: 'clock', label: t('keys.badge.waiting', { names }), detail: t('keys.badge.waitingDetail', { names, count: status.waiting.length }) };
  }
  if (status?.ready) return { tone: 'waiting', icon: 'clock', label: t('keys.badge.starting'), detail: t('keys.badge.startingDetail') };
  return { tone: 'off', icon: 'lock-open', label: t('keys.badge.off'), detail: t('keys.badge.offDetail') };
}

export function E2EEBadge({ status, public: isPublic = false, nameOf, onMakePrivate, compact = false, class: className }: Readonly<E2EEBadgeProps>) {
  const value = isSignal(status) ? status.value : status;
  const shown = describeStatus(value, isPublic, nameOf);
  return (
    <span class={cx('e2ee-badge-wrap', className)}>
      <Tooltip label={shown.detail}>
        <span
          class={cx('e2ee-badge', `is-${shown.tone}`, compact && 'is-compact')}
          // Focusable, so the explanation is there from the keyboard too.
          tabIndex={0}
          role="status"
          aria-label={compact ? shown.label : undefined}
          data-tone={shown.tone}
        >
          <Icon name={shown.icon} size={14} />
          {compact ? null : <span class="e2ee-badge-text">{shown.label}</span>}
        </span>
      </Tooltip>
      {isPublic && onMakePrivate ? (
        <Button size="xs" variant="ghost" icon="lock" onClick={onMakePrivate}>
          {t('keys.badge.makePrivate')}
        </Button>
      ) : null}
    </span>
  );
}
