// Making Aird the browser's email app: a mailto: link on any site then opens a
// new message here (navigator.registerProtocolHandler, ?compose=mailto:…).
// Browsers that can't (Safari, most phones) get nothing to press.
import { Button } from '@kit/button';
import { toast } from '@kit/toast';
import { t } from '@shell';

/** Whether this browser lets a site handle mailto: links. */
export function canHandleMailto(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.registerProtocolHandler === 'function' && globalThis.isSecureContext;
}

/** Ask the browser to send mailto: links here; it asks the person (often with a small icon by the address bar). */
export function registerMailto(): boolean {
  try {
    navigator.registerProtocolHandler('mailto', `${location.origin}/mail?compose=%s`);
    return true;
  } catch {
    return false;
  }
}

export function MailtoHandler() {
  if (!canHandleMailto()) return null;
  const register = () => {
    if (registerMailto()) toast({ message: t('mail.settings.mailtoAsked'), tone: 'info' });
    else toast({ message: t('mail.settings.mailtoFailed'), tone: 'error' });
  };
  return (
    <div class="mail-settings-row mail-settings-row-actions">
      <div>
        <span class="mail-settings-label">{t('mail.settings.mailto')}</span>
        <p class="mail-settings-hint">{t('mail.settings.mailtoHint')}</p>
      </div>
      <Button size="sm" variant="secondary" icon="mail" onClick={register}>
        {t('mail.settings.mailtoButton')}
      </Button>
    </div>
  );
}
