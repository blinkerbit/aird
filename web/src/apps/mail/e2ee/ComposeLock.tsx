// 🔒 in the composer: this message will be encrypted to everyone it goes to
// before it leaves (./send). Shown only when that is so; hover or focus names
// who it is encrypted to. Asks again a moment after the recipients change.
// With Bcc it says plainly that the message goes unencrypted (./send never
// encrypts Bcc sends: every Bcc'd person's key would show who was copied).
import { useEffect, useState } from 'preact/hooks';
import { Icon } from '@kit/icons';
import { Tooltip } from '@kit/tooltip';
import { t, useMe } from '@shell';
import type { SendRecipients } from './hooks';
import { planFor } from './send';

const WAIT_MS = 400;

type Address = { readonly email: string };
const listOf = (items: readonly Address[]) => items.map((item) => item.email.trim().toLowerCase()).join(',');

export function ComposeLock({ account, to, cc, bcc }: Readonly<{ account: string } & Omit<SendRecipients, 'drafts'>>) {
  const [names, setNames] = useState<readonly string[] | null>(null);
  const managed = useMe()?.flags['e2eeManaged'] === true;
  const key = `${account}|${listOf(to)}|${listOf(cc)}|${listOf(bcc)}`;
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      planFor(account, { to, cc, bcc }).then(
        (plan) => live && setNames(plan ? plan.people.map((person) => person.address) : null),
        () => live && setNames(null),
      );
    }, WAIT_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // The key holds everything the plan depends on.
  }, [key]);
  if (bcc.length) {
    return (
      <Tooltip label={t('mail.e2ee.bccHint')}>
        <span class="mail-e2ee-lock is-plain" tabIndex={0} role="status" aria-label={t('mail.e2ee.bccLabel')}>
          <Icon name="lock-open" size={14} />
          <span>{t('mail.e2ee.bcc')}</span>
        </span>
      </Tooltip>
    );
  }
  if (!names) return null;
  return (
    <Tooltip label={t(managed ? 'mail.e2ee.lockHintManaged' : 'mail.e2ee.lockHint', { people: names.join(', ') })}>
      <span class="mail-e2ee-lock" tabIndex={0} role="status" aria-label={t('mail.e2ee.lockLabel')}>
        <Icon name="lock" size={14} />
        <span>{t('mail.e2ee.lock')}</span>
      </span>
    </Tooltip>
  );
}
