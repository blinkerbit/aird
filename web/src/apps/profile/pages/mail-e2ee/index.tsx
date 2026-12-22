// Profile → Mail → "Encrypt my stored mail" (flag e2ee; pages/mail.tsx loads
// this file only then). Off: what changes, the warning about other mail apps,
// "also encrypt existing mail", and Turn on with the word typed. On: since
// when, the key, the existing-mail option with its progress, and Turn off.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { Check } from '@kit/field';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { navigate, t, useMe } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { problem } from '../common';
import { CONFIRM_WORD, loadSwitch, serverCode, setExisting, turnOff, turnOn, type MailSwitch } from './setup';

const NOTES = ['readable', 'sent', 'shared', 'keyType'] as const;

/** A fingerprint in groups of four, the way key tools show it. */
export function groupedFp(fp: string): string {
  return fp.toUpperCase().replace(/(.{4})/g, '$1 ').trim();
}

function failureText(error: unknown): string {
  const code = serverCode(error);
  if (code === 'key_rejected') return t('profile.mail.e2ee.rejected');
  if (code === 'unavailable') return t('profile.mail.e2ee.unavailable');
  return problem(error);
}

function Notes() {
  return (
    <ul class="e2ee-sees">
      {NOTES.map((note) => (
        <li key={note}>{t(`profile.mail.e2ee.note.${note}`)}</li>
      ))}
    </ul>
  );
}

/** Next to the switch: drafts are the one thing it never encrypts (Stalwart leaves drafts as they are). */
function DraftsNote() {
  return (
    <p class="settings-row e2ee-status is-off" role="note">
      <Icon name="pencil" size={16} />
      <span>{t('profile.mail.e2ee.drafts')}</span>
    </p>
  );
}

function Progress({ lib }: Readonly<{ lib: E2EELib }>) {
  const status = lib.migrationStatus.value;
  if (status.section !== 'mail' || !status.running) return null;
  return (
    <p class="settings-row settings-hint" role="status">
      {status.total ? t('profile.mail.e2ee.progress', { done: status.done, total: status.total }) : t('profile.mail.e2ee.progressStart')}
    </p>
  );
}

function OffView({ lib, data, onChange }: Readonly<{ lib: E2EELib; data: MailSwitch; onChange: (next: MailSwitch) => void }>) {
  const me = useMe();
  const [existing, setExistingWanted] = useState(false);
  const start = async () => {
    const typed = await promptDialog({
      title: t('profile.mail.e2ee.confirmTitle'),
      body: t('profile.mail.e2ee.confirmBody', { word: CONFIRM_WORD }),
      label: t('profile.mail.e2ee.confirmLabel', { word: CONFIRM_WORD }),
      confirmLabel: t('profile.mail.e2ee.turnOn'),
      validate: (text) => (text.trim() === CONFIRM_WORD ? null : t('profile.mail.e2ee.confirmWrong', { word: CONFIRM_WORD })),
    });
    if (typed?.trim() !== CONFIRM_WORD) return;
    const next = await turnOn(lib, data, { user: me?.user.username ?? '', name: me?.user.displayName ?? '', existing });
    onChange(next);
    markSaved();
    toast({ message: t('profile.mail.e2ee.turnedOn'), tone: 'success' });
  };
  return (
    <>
      <p class="settings-row e2ee-status is-waiting" role="note">
        <Icon name="shield-alert" size={18} />
        <span>{t('profile.mail.e2ee.warning')}</span>
      </p>
      <Notes />
      <div class="settings-row">
        <Check label={t('profile.mail.e2ee.existing')} description={t('profile.mail.e2ee.existingHint')} checked={existing} onChange={setExistingWanted} />
      </div>
      <DraftsNote />
      <div class="settings-row-actions">
        <Button variant="primary" icon="lock" disabled={!data.available} onClick={start} onError={(error) => toast({ message: failureText(error), tone: 'error' })}>
          {t('profile.mail.e2ee.turnOn')}
        </Button>
      </div>
      {data.available ? null : <p class="settings-row settings-hint">{t('profile.mail.e2ee.unavailable')}</p>}
    </>
  );
}

function OnView({ lib, data, onChange }: Readonly<{ lib: E2EELib; data: MailSwitch; onChange: (next: MailSwitch) => void }>) {
  const stop = async () => {
    const ok = await confirmDialog({ title: t('profile.mail.e2ee.offTitle'), body: t('profile.mail.e2ee.offBody'), confirmLabel: t('profile.mail.e2ee.turnOff'), danger: true });
    if (!ok) return;
    onChange(await turnOff(lib));
    markSaved();
    toast({ message: t('profile.mail.e2ee.turnedOff'), tone: 'success' });
  };
  const toggleExisting = (want: boolean) => {
    setExisting(lib, want).then(
      (next) => {
        onChange(next);
        markSaved();
      },
      (error: unknown) => toast({ message: failureText(error), tone: 'error' }),
    );
  };
  return (
    <>
      <p class="settings-row e2ee-status is-on" role="status">
        <Icon name="lock" size={18} />
        <span>{data.onAt ? t('profile.mail.e2ee.onSince', { when: formatInstant(data.onAt, { dateStyle: 'medium' }) }) : t('profile.mail.e2ee.on')}</span>
      </p>
      <p class="settings-row settings-hint">
        {t('profile.mail.e2ee.key', { fp: groupedFp(data.fp) })}
      </p>
      <Notes />
      <div class="settings-row">
        <Check label={t('profile.mail.e2ee.existing')} description={t('profile.mail.e2ee.existingHint')} checked={data.existing} onChange={toggleExisting} />
      </div>
      <Progress lib={lib} />
      <DraftsNote />
      <div class="settings-row-actions">
        <Button variant="secondary" icon="lock-open" onClick={stop} onError={(error) => toast({ message: failureText(error), tone: 'error' })}>
          {t('profile.mail.e2ee.turnOff')}
        </Button>
      </div>
    </>
  );
}

function Body({ lib, data, onChange }: Readonly<{ lib: E2EELib; data: MailSwitch; onChange: (next: MailSwitch) => void }>) {
  const keys = lib.e2ee.state.value;
  if (!data.mailbox) return <p class="settings-row settings-hint">{t('profile.mail.noMailbox')}</p>;
  if (keys !== 'on' && data.state !== 'on') {
    return (
      <div class="settings-row profile-link-row">
        <Icon name="key-round" size={18} />
        <span>{t(keys === 'off' ? 'profile.mail.e2ee.needKeys' : 'profile.mail.e2ee.needDevice')}</span>
        <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate('/profile/security')}>
          {t('profile.mail.e2ee.keysLink')}
        </Button>
      </div>
    );
  }
  return data.state === 'on' ? <OnView lib={lib} data={data} onChange={onChange} /> : <OffView lib={lib} data={data} onChange={onChange} />;
}

export function MailE2EECard() {
  const [lib, setLib] = useState<E2EELib | null>(null);
  const [data, setData] = useState<MailSwitch | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadE2EE()
      .then(async (loaded) => {
        setLib(() => loaded);
        setData(await loadSwitch(loaded));
      })
      .catch(() => setFailed(true));
  };
  useEffect(load, []);
  let shown = <Skeleton lines={3} />;
  if (failed) shown = <ErrorState title={t('profile.mail.e2ee.loadFailed')} onRetry={load} />;
  else if (lib && data) shown = <Body lib={lib} data={data} onChange={setData} />;
  return (
    <SettingsGroup title={t('profile.mail.e2ee.title')} hint={t(useMe()?.flags['e2eeManaged'] === true ? 'profile.mail.e2ee.hintManaged' : 'profile.mail.e2ee.hint')}>
      {shown}
    </SettingsGroup>
  );
}
