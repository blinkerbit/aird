// /keys/admin-key: the site's admin recovery kit (docs/e2ee-admin-recovery.md
// §2.1, §7), opened from Admin → Security → Admin recovery key. lib/e2ee makes
// it here in the admin's browser (createAdminKey): the 24 words are shown
// once and kept as a PDF, a print or written down (./kit, with the admin
// kit's own words and no email), one word is typed back, and then save()
// signs the key record with this account's keys and sends only its public
// half. It needs the admin's own encryption on and this device approved.
// ?new=1 makes a new key in place of the current one: managed devices swap to
// it and the old kit stops working.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { e2eeErrorText } from '@kit/e2ee';
import type { E2EELib } from '@kit/e2ee/lib';
import { navigate, t, useMe } from '@shell';
import { ConfirmWord, KeysFrame, KeysOutcome, KeysWarning, useLeaveGuard } from './frame';
import { adminKitFacts, groupKeyId, KitStep, type KitFacts, type SavedHow } from './kit';
import { refusalCode } from './managed';

type Step = 'intro' | 'kit' | 'confirm' | 'save' | 'done';
type Made = Awaited<ReturnType<E2EELib['createAdminKey']>>;

/** Where the guide comes from and goes back to. */
export const ADMIN_RECOVERY = '/admin/security';

const SAVE_ERRORS = new Set(['not_on', 'admin_only', 'malformed']);

function failureText(failure: unknown): string {
  const code = refusalCode(failure);
  return SAVE_ERRORS.has(code) ? t(`keys.adminKey.error.${code}`) : e2eeErrorText(failure);
}

export function AdminKeyPage({ lib, renew }: Readonly<{ lib: E2EELib; renew: boolean }>) {
  const who = useMe();
  const [step, setStep] = useState<Step>('intro');
  const [made, setMade] = useState<{ key: Made; facts: KitFacts } | null>(null);
  const [savedId, setSavedId] = useState('');
  const [kept, setKept] = useState<ReadonlySet<SavedHow>>(new Set());
  useLeaveGuard(made !== null && step !== 'done');
  const ready = lib.e2ee.state.value === 'on';
  const back = () => navigate(ADMIN_RECOVERY);

  if (who && !who.user.isAdmin) {
    return (
      <KeysFrame
        title={t('keys.adminKey.title')}
        lead={<p>{t('keys.adminKey.adminOnly')}</p>}
        actions={
          <Button variant="primary" iconRight="arrow-right" onClick={() => navigate('/profile/security')}>
            {t('keys.setup.toSecurity')}
          </Button>
        }
      />
    );
  }

  if (step === 'done') {
    return (
      <KeysFrame
        title={t('keys.adminKey.doneTitle')}
        lead={<p>{t('keys.adminKey.doneLead', { id: groupKeyId(savedId) })}</p>}
        actions={
          <Button variant="primary" icon="check" onClick={back}>
            {t('keys.adminKey.toAdmin')}
          </Button>
        }
      />
    );
  }

  if (step === 'intro' || !made) {
    return (
      <Intro
        renew={renew}
        ready={ready}
        create={() => lib.createAdminKey()}
        onCancel={back}
        onMade={(key) => {
          setMade({ key, facts: adminKitFacts(key.id) });
          setStep('kit');
        }}
      />
    );
  }

  const words = made.key.words;
  if (step === 'kit') {
    return (
      <KeysFrame
        step={[2, 4]}
        title={t('keys.adminKey.kitTitle')}
        lead={<p>{t('keys.adminKey.kitLead')}</p>}
        actions={
          <>
            {kept.size ? null : <span class="keys-hint keys-actions-note">{t('keys.kit.saveFirst')}</span>}
            <Button variant="primary" iconRight="arrow-right" disabled={!kept.size} onClick={() => setStep('confirm')}>
              {t('keys.next')}
            </Button>
          </>
        }
      >
        <KitStep words={words} facts={made.facts} email={false} onSaved={(how) => setKept((was) => new Set([...was, how]))} />
      </KeysFrame>
    );
  }

  if (step === 'confirm') return <ConfirmWord step={[3, 4]} words={words} onBack={() => setStep('kit')} onConfirmed={() => setStep('save')} />;

  return (
    <SaveStep
      made={made.key}
      onBack={() => setStep('kit')}
      onSaved={() => {
        // The words go from memory with the guide's state; only the id stays to show.
        setSavedId(made.key.id);
        setMade(null);
        setStep('done');
      }}
    />
  );
}

/** Step 1: what the kit is, and making it (only with this admin's own encryption on here). */
function Intro({ renew, ready, create, onCancel, onMade }: Readonly<{ renew: boolean; ready: boolean; create: () => Promise<Made>; onCancel: () => void; onMade: (key: Made) => void }>) {
  const [error, setError] = useState<string | null>(null);
  const make = async () => {
    setError(null);
    try {
      onMade(await create());
    } catch (failure) {
      setError(failureText(failure));
      throw failure;
    }
  };
  return (
    <KeysFrame
      step={[1, 4]}
      title={t(renew ? 'keys.adminKey.newTitle' : 'keys.adminKey.title')}
      lead={<p>{t(renew ? 'keys.adminKey.newLead' : 'keys.adminKey.lead')}</p>}
      actions={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t('keys.cancel')}
          </Button>
          {ready ? null : (
            <Button variant="secondary" iconRight="arrow-right" onClick={() => navigate('/profile/security')}>
              {t('keys.setup.toSecurity')}
            </Button>
          )}
          <Button variant="primary" icon="key-round" disabled={!ready} onClick={make} onError={() => undefined}>
            {t('keys.adminKey.make')}
          </Button>
        </>
      }
    >
      <KeysWarning>{t('keys.adminKey.offline')}</KeysWarning>
      {ready ? null : <KeysWarning tone="info">{t('keys.adminKey.needsOwn')}</KeysWarning>}
      <KeysOutcome error={error} />
    </KeysFrame>
  );
}

/** Step 4: sign the key record with this account's keys and send its public half. */
function SaveStep({ made, onBack, onSaved }: Readonly<{ made: Made; onBack: () => void; onSaved: () => void }>) {
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    try {
      await made.save();
    } catch (failure) {
      setError(failureText(failure));
      throw failure;
    }
    onSaved();
  };
  return (
    <KeysFrame
      step={[4, 4]}
      title={t('keys.adminKey.saveTitle')}
      lead={<p>{t('keys.adminKey.saveLead')}</p>}
      actions={
        <>
          <Button variant="ghost" icon="arrow-left" onClick={onBack}>
            {t('keys.confirm.back')}
          </Button>
          <Button variant="primary" icon="check" onClick={save} onError={() => undefined}>
            {t('keys.adminKey.save')}
          </Button>
        </>
      }
    >
      <KeysOutcome error={error} />
    </KeysFrame>
  );
}
