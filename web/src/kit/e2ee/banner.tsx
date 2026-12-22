// The gentle "Turn on end-to-end encryption" banner. "Not now" hides it for
// 14 days on this browser. When an admin requires encryption it can't be
// hidden and says so. The keys section's always-on part shows it while
// encryption is off (kit/e2ee/host); a section may show it in place too.
// Plain buttons with the kit's button classes (same look and states): kit/button
// here would split one of the first load's chunks.
import { useState } from 'preact/hooks';
import { t } from '@lib/i18n';
import { readStored, writeStored } from '@lib/storage';
import { cx } from '../cx';
import { Icon } from '../icons';

const HIDDEN_KEY = 'keys.banner.hiddenUntil';
export const BANNER_HIDE_DAYS = 14;
const DAY_MS = 86_400_000;

/** Whether "Not now" was pressed less than 14 days ago. */
export function bannerHidden(now = Date.now()): boolean {
  const until = readStored<number>(HIDDEN_KEY);
  return typeof until === 'number' && until > now;
}

/** Hide the banner for 14 days. */
export function hideBanner(now = Date.now()): void {
  writeStored(HIDDEN_KEY, now + BANNER_HIDE_DAYS * DAY_MS);
}

export interface E2EEBannerProps {
  /** "Turn on": opens the setup guide. */
  onTurnOn: () => void;
  /** After "Not now" (the banner already hid itself). */
  onDismiss?: () => void;
  /** An admin requires it: no "Not now". */
  required?: boolean;
  /** Shown as a floating card (the shell) rather than in the page's flow. */
  floating?: boolean;
  /** A managed account (/api/me flags.e2eeManaged): neutral words, no "only you". */
  managed?: boolean;
  class?: string;
}

export function E2EEBanner({ onTurnOn, onDismiss, required = false, floating = false, managed = false, class: className }: Readonly<E2EEBannerProps>) {
  const [hidden, setHidden] = useState(() => !required && bannerHidden());
  if (hidden) return null;
  let body = t(managed ? 'keys.banner.bodyManaged' : 'keys.banner.body');
  if (required) body = t('keys.banner.requiredBody');
  return (
    <aside class={cx('e2ee-banner', floating && 'is-floating', required && 'is-required', className)} aria-label={t('keys.banner.label')}>
      <span class="e2ee-banner-icon" aria-hidden="true">
        <Icon name="lock" size={20} />
      </span>
      <div class="e2ee-banner-main">
        <p class="e2ee-banner-title">{required ? t('keys.banner.requiredTitle') : t('keys.banner.title')}</p>
        <p class="e2ee-banner-body">{body}</p>
      </div>
      <div class="e2ee-banner-actions">
        {required ? null : (
          <button
            type="button"
            class="btn kit-btn btn-ghost btn-sm"
            onClick={() => {
              hideBanner();
              setHidden(true);
              onDismiss?.();
            }}
          >
            {t('keys.banner.later')}
          </button>
        )}
        <button type="button" class="btn kit-btn btn-primary btn-sm" onClick={onTurnOn}>
          <Icon name="lock" size={16} />
          {t('keys.banner.turnOn')}
        </button>
      </div>
    </aside>
  );
}
