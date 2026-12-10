// Pick another mailbox to move or copy mail into: the person's own accounts and
// the shared and group mailboxes they can write to (not the one the mail is in).
import { useState } from 'preact/hooks';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { RadioGroup } from '@kit/field';
import { EmptyState } from '@kit/states';
import { t } from '@shell';
import { useMailAccounts } from '../data/accounts';

export interface AccountPickerProps {
  readonly title: string;
  /** The account the mail is in now. */
  readonly exclude: string;
  readonly onDone: (account: string | null) => void;
}

export function AccountPicker({ title, exclude, onDone }: Readonly<AccountPickerProps>) {
  const { accounts } = useMailAccounts();
  const choices = accounts.filter((account) => account.id !== exclude && !account.isReadOnly);
  const [picked, setPicked] = useState(choices[0]?.id ?? '');
  return (
    <Dialog
      open
      size="sm"
      title={title}
      onClose={() => onDone(null)}
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('mail.tabs.cancel')}
          </Button>
          <Button variant="primary" disabled={!picked} onClick={() => onDone(picked || null)}>
            {t('mail.accounts.next')}
          </Button>
        </>
      }
    >
      {choices.length ? (
        <RadioGroup<string>
          label={t('mail.accounts.pick')}
          value={picked}
          onChange={setPicked}
          options={choices.map((account) => ({ value: account.id, label: account.name, description: account.isPersonal ? t('mail.accounts.own') : t('mail.accounts.shared') }))}
        />
      ) : (
        <EmptyState icon="inbox" title={t('mail.accounts.none')} />
      )}
    </Dialog>
  );
}
