// Where an encrypted thing would be, on a device that can't open it yet:
// "This needs your keys", with a way to approve this device. Also covers the
// other reasons a section can't show encrypted content (docs/e2ee-api.md §7):
// waiting for keys, no longer a member, the old Android app.
import type { MessageKey } from '@contracts/ui';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';

export type LockedReason = 'locked' | 'no_key' | 'not_member' | 'off' | 'required-app-update';

/** Where "Approve this device" and "Turn on" go (the shell follows these links in place). */
export const APPROVE_HREF = '/keys/approve';
export const SETUP_HREF = '/keys/setup';

export interface LockedNoticeProps {
  /**
   * locked: this device has no keys yet (the default). no_key: waiting for
   * someone here to share the keys. not_member: removed. off: the person hasn't
   * turned encryption on. required-app-update: open it in the browser.
   */
  reason?: LockedReason;
  /** Instead of following the link (a section that handles it itself). */
  onAction?: () => void;
  /** One line, for list rows and chips. */
  compact?: boolean;
  class?: string;
}

const TITLE: Readonly<Record<LockedReason, MessageKey>> = {
  locked: 'keys.locked.title',
  no_key: 'keys.error.no_key',
  not_member: 'keys.error.not_member',
  off: 'keys.locked.offTitle',
  'required-app-update': 'keys.error.required-app-update',
};
const BODY: Readonly<Record<LockedReason, MessageKey | null>> = {
  locked: 'keys.locked.body',
  no_key: 'keys.locked.noKeyBody',
  not_member: null,
  off: 'keys.locked.offBody',
  'required-app-update': null,
};

function actionFor(reason: LockedReason): { href: string; label: string } | null {
  if (reason === 'locked') return { href: APPROVE_HREF, label: t('keys.locked.approve') };
  if (reason === 'off') return { href: SETUP_HREF, label: t('keys.locked.turnOn') };
  return null;
}

export function LockedNotice({ reason = 'locked', onAction, compact = false, class: className }: Readonly<LockedNoticeProps>) {
  const action = actionFor(reason);
  const body = BODY[reason];
  const icon = reason === 'no_key' ? 'clock' : 'lock';
  return (
    <div class={cx('e2ee-locked', compact && 'is-compact', className)} role="note" data-reason={reason}>
      <Icon name={icon} size={compact ? 14 : 22} class="e2ee-locked-icon" />
      <div class="e2ee-locked-main">
        <p class="e2ee-locked-title">{t(TITLE[reason])}</p>
        {body && !compact ? <p class="e2ee-locked-body">{t(body)}</p> : null}
      </div>
      {action ? (
        <a
          class={cx('btn kit-btn btn-primary', compact ? 'btn-xs' : 'btn-sm')}
          href={action.href}
          onClick={(event) => {
            if (!onAction) return;
            event.preventDefault();
            onAction();
          }}
        >
          {action.label}
        </a>
      ) : null}
    </div>
  );
}
