// Mail and calendar: your address, mailboxes shared with you, the calendar
// feed for other calendar apps, and calendars your events are copied to.
// With the Planner on (flag 'planner') the feed carries task titles too, and
// "Reset link" makes a new private link (the old one stops working).
import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatSize } from '@lib/files';
import { resetFeed } from '@shell/parts/planner';
import { navigate, t, useMe } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { addCalendarCopy, loadMail, removeCalendarCopy, type AccountMail } from '../api';
import { CopyRow, Outcome, problem, useHoldReloads, useSubmitButton } from './common';

export function MailPage() {
  const who = useMe();
  const [data, setData] = useState<AccountMail | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadMail().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('profile.mail.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={8} />;
  return (
    <>
      <SettingsGroup title={t('profile.mail.mailbox')} hint={t('profile.mail.mailboxHint', { size: formatSize(data.quotaBytes), count: data.sendPerDay })}>
        {data.address ? <CopyRow label={t('profile.mail.address')} value={data.address} /> : <p class="settings-row settings-hint">{t('profile.mail.noMailbox')}</p>}
        <div class="settings-row profile-link-row">
          <Icon name="key-round" size={18} />
          <span>{t('profile.mail.appsNote')}</span>
          <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate('/profile/app-passwords')}>
            {t('profile.mail.appsLink')}
          </Button>
        </div>
      </SettingsGroup>
      {data.shared.length ? (
        <SettingsGroup title={t('profile.mail.shared')} hint={t('profile.mail.sharedHint')}>
          <ul class="settings-list">
            {data.shared.map((box) => (
              <li key={box.address} class="settings-item">
                <Icon name="users" size={20} />
                <div class="settings-item-main">
                  <span>{box.name || box.address}</span>
                  {box.name ? <span class="settings-item-sub">{box.address}</span> : null}
                </div>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      <SettingsGroup title={t('profile.mail.feed')} hint={who?.flags['planner'] === true ? t('profile.mail.feedHintTasks') : t('profile.mail.feedHint')}>
        <CopyRow label={t('profile.mail.feedWebcal')} value={data.webcalUrl} />
        <CopyRow label={t('profile.mail.feedHttps')} value={data.feedUrl} hint={t('profile.mail.feedPrivate')} />
        <div class="settings-row flex-wrap gap-2">
          <a class="btn btn-sm btn-soft btn-primary kit-btn" href={data.webcalUrl}>
            <Icon name="calendar" size={16} />
            {t('profile.mail.feedOpen')}
          </a>
          {who?.flags['planner'] === true && data.feedUrl ? <ResetFeedButton onReset={(feedUrl, webcalUrl) => setData({ ...data, feedUrl, webcalUrl })} /> : null}
        </div>
      </SettingsGroup>
      <CopiesGroup data={data} onChange={setData} />
      {who?.flags['e2ee'] === true ? <MailE2EEGroup /> : null}
    </>
  );
}

/** "Reset link": a new private feed link, after a confirm (apps subscribed to the old one stop updating). */
function ResetFeedButton({ onReset }: Readonly<{ onReset: (feedUrl: string, webcalUrl: string) => void }>) {
  const reset = async () => {
    const ok = await confirmDialog({
      title: t('profile.mail.feedResetTitle'),
      body: t('profile.mail.feedResetBody'),
      confirmLabel: t('profile.mail.feedReset'),
      danger: true,
    });
    if (!ok) return;
    try {
      const answer: { url: string; webcalUrl?: string } = await resetFeed();
      onReset(answer.url, answer.webcalUrl ?? answer.url.replace(/^https?:\/\//, 'webcal://'));
      toast({ message: t('profile.mail.feedResetDone'), tone: 'success' });
    } catch (failure) {
      toast({ message: t('profile.mail.feedResetFailed', { reason: problem(failure) }), tone: 'error' });
      throw failure;
    }
  };
  return (
    <Button size="sm" variant="ghost" icon="refresh" onClick={reset}>
      {t('profile.mail.feedReset')}
    </Button>
  );
}

/** "Encrypt my stored mail" (./mail-e2ee), loaded on its own with the e2ee flag on. */
function MailE2EEGroup() {
  const [Card, setCard] = useState<ComponentType | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    import('./mail-e2ee').then(
      (module) => setCard(() => module.MailE2EECard),
      () => setFailed(true),
    );
  }, []);
  if (Card) return <Card />;
  return <SettingsGroup title={t('profile.mail.e2ee.title')}>{failed ? <Outcome error={t('profile.mail.e2ee.loadFailed')} /> : <Skeleton lines={2} />}</SettingsGroup>;
}

function CopiesGroup({ data, onChange }: Readonly<{ data: AccountMail; onChange: (next: AccountMail) => void }>) {
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  useHoldReloads(Boolean(label || url || username || password));
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();

  const add = async () => {
    setError(null);
    try {
      const copy = await addCalendarCopy({ label: label.trim(), url: url.trim(), username: username.trim(), password });
      onChange({ ...data, calendarCopies: [...data.calendarCopies, copy] });
      setLabel('');
      setUrl('');
      setUsername('');
      setPassword('');
      markSaved();
      toast({ message: t('profile.mail.copyAdded', { label: copy.label }), tone: 'success' });
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };

  return (
    <SettingsGroup title={t('profile.mail.copies')} hint={t('profile.mail.copiesHint')}>
      {data.calendarCopies.length ? (
        <ul class="settings-list">
          {data.calendarCopies.map((copy) => (
            <li key={copy.id} class="settings-item">
              <Icon name="calendar-days" size={20} />
              <div class="settings-item-main">
                <span>{copy.label}</span>
                {copy.host ? <span class="settings-item-sub">{copy.host}</span> : null}
              </div>
              <Button
                size="sm"
                variant="ghost"
                icon="trash"
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: t('profile.mail.copyRemoveTitle'),
                    body: t('profile.mail.copyRemoveBody', { label: copy.label }),
                    confirmLabel: t('profile.mail.copyRemove'),
                    danger: true,
                  });
                  if (!ok) return;
                  await removeCalendarCopy(copy.id);
                  onChange({ ...data, calendarCopies: data.calendarCopies.filter((other) => other.id !== copy.id) });
                  markSaved();
                  toast({ message: t('profile.mail.copyRemoved', { label: copy.label }), tone: 'success' });
                }}
                onError={(failure) => toast({ message: problem(failure), tone: 'error' })}
              >
                {t('profile.mail.copyRemove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <form class="settings-row profile-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('profile.mail.copyLabel')} value={label} onValue={setLabel} maxLength={80} placeholder={t('profile.mail.copyLabelPlaceholder')} />
        <TextField type="url" label={t('profile.mail.copyUrl')} value={url} onValue={setUrl} maxLength={500} placeholder="https://" hint={t('profile.mail.copyUrlHint')} />
        <TextField label={t('profile.mail.copyUser')} value={username} onValue={setUsername} autoComplete="off" />
        <TextField type="password" label={t('profile.mail.copyPassword')} value={password} onValue={setPassword} autoComplete="new-password" />
        <div class="settings-row-actions">
          <Button ref={submit.ref} variant="secondary" icon="plus" onClick={add}>
            {t('profile.mail.copyAdd')}
          </Button>
        </div>
      </form>
      <Outcome error={error} />
    </SettingsGroup>
  );
}
