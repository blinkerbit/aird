// "Asha's keys changed. Check the safety number." Shown on a person's
// profile, in the chats you share with them, and before you share keys with
// them (docs/e2ee-format.md §4). "Check" opens the safety number in Profile →
// Security; a section may handle it itself.
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';
import { Button } from '../button';

/** Profile → Security, opened at this person's safety number. */
export function safetyHref(user: string): string {
  return `/profile/security?safety=${encodeURIComponent(user)}`;
}

export interface KeyChangeWarningProps {
  /** Their username. */
  user: string;
  /** Their name, when known; the username otherwise. */
  name?: string;
  /** Instead of the link to the safety number. */
  onCheck?: () => void;
  /** "I checked": hides the warning (lib/e2ee remembers the new keys). */
  onDismiss?: () => unknown;
  /** Leave out "Check safety number" (shown beside the number already). */
  hideCheck?: boolean;
  compact?: boolean;
  class?: string;
}

export function KeyChangeWarning({ user, name, onCheck, onDismiss, hideCheck = false, compact = false, class: className }: Readonly<KeyChangeWarningProps>) {
  const who = name?.trim() || user;
  return (
    <div class={cx('e2ee-key-change', compact && 'is-compact', className)} role="alert" data-user={user}>
      <Icon name="shield-alert" size={compact ? 14 : 18} class="e2ee-key-change-icon" />
      <p class="e2ee-key-change-text">
        <span class="e2ee-key-change-title">{t('keys.keyChange.title', { name: who })}</span>
        {compact ? null : <span class="e2ee-key-change-hint">{t('keys.keyChange.hint')}</span>}
      </p>
      <div class="e2ee-key-change-actions">
        {hideCheck ? null : (
          <a
            class="btn kit-btn btn-sm kit-btn-secondary"
            href={safetyHref(user)}
            onClick={(event) => {
              if (!onCheck) return;
              event.preventDefault();
              onCheck();
            }}
          >
            {t('keys.keyChange.check')}
          </a>
        )}
        {onDismiss ? (
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            {t('keys.keyChange.checked')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
