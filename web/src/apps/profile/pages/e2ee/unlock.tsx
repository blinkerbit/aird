// Ways to approve a new device yourself: a passkey (add one), a passphrase
// (set or change it, with the strength meter), and the recovery kit (make a
// new one at /keys/kit; the old kit stops working). The admin lock of a
// managed account (kind 'admin', docs/e2ee-admin-recovery.md §2.2) is one of
// /api/keys/me's unlocks too, but it is never listed here.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, openDialog, type DialogSlot } from '@kit/dialog';
import { e2eeErrorText } from '@kit/e2ee';
import { settle, type E2EELib } from '@kit/e2ee/lib';
import { PassphraseFields, passphraseReady } from '@kit/e2ee/strength';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout/breakpoint';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';

/** The unlock methods the person sees: never the admin lock. */
export function personalUnlocks<T extends { readonly kind: string }>(unlocks: readonly T[]): T[] {
  return unlocks.filter((unlock) => unlock.kind !== 'admin');
}

function PassphraseDialog({ lib, slot, change, managed }: Readonly<{ lib: E2EELib; slot: DialogSlot<true>; change: boolean; managed: boolean }>) {
  const phone = useBreakpoint() === 'phone';
  const [passphrase, setPassphrase] = useState('');
  const [again, setAgain] = useState('');
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setTried(true);
    setError(null);
    if (!passphraseReady(passphrase, again)) throw new Error('passphrase not ready');
    try {
      await lib.setPassphrase(passphrase);
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    }
    slot.done(true);
  };
  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={change ? t('keys.card.unlock.changeTitle') : t('keys.card.unlock.setTitle')}
      description={t(managed ? 'keys.card.unlock.passphraseLeadManaged' : 'keys.card.unlock.passphraseLead')}
      size="sm"
      variant={phone ? 'sheet' : 'dialog'}
      dismissable={!passphrase}
      initialFocus="input"
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('keys.cancel')}
          </Button>
          <Button variant="primary" icon="key-round" onClick={save} onError={() => undefined}>
            {t('keys.card.unlock.save')}
          </Button>
        </>
      }
    >
      <form
        class="e2ee-form"
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <PassphraseFields passphrase={passphrase} again={again} onPassphrase={setPassphrase} onAgain={setAgain} tried={tried} />
      </form>
      {error ? (
        <p class="settings-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

export function UnlockGroup({ lib, managed = false }: Readonly<{ lib: E2EELib; managed?: boolean }>) {
  const [prf, setPrf] = useState(false);
  const unlocks = personalUnlocks(lib.e2ee.me.value?.unlocks ?? []);
  const passkeys = unlocks.filter((unlock) => unlock.kind === 'passkey');
  const hasPassphrase = unlocks.some((unlock) => unlock.kind === 'passphrase');

  useEffect(() => {
    settle(() => lib.passkeyPrfSupported()).then(setPrf, () => setPrf(false));
  }, [lib]);

  const addPasskey = async () => {
    try {
      await lib.addPasskey();
    } catch (failure) {
      toast({ message: e2eeErrorText(failure), tone: 'error' });
      throw failure;
    }
    markSaved();
    toast({ message: t('keys.card.unlock.passkeyAdded'), tone: 'success' });
  };

  const passphrase = async () => {
    const saved = await openDialog<true>((slot) => <PassphraseDialog lib={lib} slot={slot} change={hasPassphrase} managed={managed} />);
    if (!saved) return;
    markSaved();
    toast({ message: hasPassphrase ? t('keys.card.unlock.changed') : t('keys.card.unlock.set'), tone: 'success' });
  };

  const passkeyName = (params: Readonly<Record<string, unknown>>) => (typeof params['name'] === 'string' && params['name'] ? params['name'] : t('keys.card.unlock.passkey'));
  let passkeysText = prf ? t('keys.card.unlock.noPasskey') : t('keys.card.unlock.passkeyUnsupported');
  if (passkeys.length) passkeysText = passkeys.map((unlock) => passkeyName(unlock.params)).join(', ');

  return (
    <SettingsGroup title={t('keys.card.unlock.title')} hint={t('keys.card.unlock.hint')}>
      <ul class="settings-list">
        <li class="settings-item">
          <Icon name="fingerprint" size={20} />
          <div class="settings-item-main">
            <span>{t('keys.card.unlock.passkeys')}</span>
            <span class="settings-item-sub">{passkeysText}</span>
          </div>
          {prf ? (
            <Button size="sm" variant="secondary" icon="plus" onClick={addPasskey} onError={() => undefined}>
              {t('keys.card.unlock.addPasskey')}
            </Button>
          ) : null}
        </li>
        <li class="settings-item">
          <Icon name="key-round" size={20} />
          <div class="settings-item-main">
            <span>{t('keys.card.unlock.passphrase')}</span>
            <span class="settings-item-sub">{hasPassphrase ? t('keys.card.unlock.passphraseSet') : t('keys.card.unlock.passphraseNone')}</span>
          </div>
          <Button size="sm" variant="secondary" icon={hasPassphrase ? 'pencil' : 'plus'} onClick={passphrase}>
            {hasPassphrase ? t('keys.card.unlock.change') : t('keys.card.unlock.setOne')}
          </Button>
        </li>
        <li class="settings-item">
          <Icon name="file-text" size={20} />
          <div class="settings-item-main">
            <span>{t('keys.card.unlock.kit')}</span>
            <span class="settings-item-sub">{t('keys.card.unlock.kitHint')}</span>
          </div>
          <Button size="sm" variant="secondary" icon="refresh" onClick={() => navigate('/keys/kit')}>
            {t('keys.card.unlock.newKit')}
          </Button>
        </li>
      </ul>
    </SettingsGroup>
  );
}
