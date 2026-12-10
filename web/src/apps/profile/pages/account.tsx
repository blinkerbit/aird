// Your account: photo (or initials on a colour), who you are here, storage,
// and suggesting someone for an invite.
import { useRef, useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import { Button } from '@kit/button';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { formatSize } from '@lib/files';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { nominate, removePhoto, setPhotoColour, uploadPhoto, type AccountOverview, type AvatarState } from '../api';
import { cropPhoto } from '../avatar-crop';
import type { ProfilePageProps } from '../ProfileScreen';
import { refreshOverview } from '../state';
import { dateText, Outcome, problem, useHoldReloads, useSubmitButton, whenText } from './common';

const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PHOTO_MAX = 10 * 1024 * 1024;

/** The old endpoint answers in English; these are the ones worth saying in the person's words. */
const PHOTO_ERRORS: Readonly<Record<string, MessageKey>> = {
  'Image is too large': 'profile.photo.tooLarge',
  'Use a JPEG, PNG, or WebP image': 'profile.photo.wrongType',
  'Image dimensions are too large': 'profile.photo.tooBig',
  'Image processing is not available on this server': 'profile.photo.noProcessing',
};

function photoProblem(error: unknown): string {
  const key = error instanceof Error ? PHOTO_ERRORS[error.message] : undefined;
  return key ? t(key) : problem(error);
}

export function AccountPage({ account }: Readonly<ProfilePageProps>) {
  if (account.token) {
    return (
      <SettingsGroup title={t('profile.token.title')}>
        <p class="settings-hint">{t('profile.token.body')}</p>
      </SettingsGroup>
    );
  }
  return (
    <>
      {account.avatar ? <PhotoGroup account={account} avatar={account.avatar} /> : null}
      <DetailsGroup account={account} />
      <InviteGroup />
    </>
  );
}

function PhotoGroup({ account, avatar }: Readonly<{ account: AccountOverview; avatar: AvatarState }>) {
  const [version, setVersion] = useState(0);
  const [busyColour, setBusyColour] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  useHoldReloads(uploading);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const name = account.displayName || account.username;
  const src = version ? `${avatar.url}?v=${version}` : avatar.url;

  const changed = async (done: string) => {
    setVersion(Date.now());
    await refreshOverview();
    markSaved();
    toast({ message: done, tone: 'success' });
  };

  const chosen = async (file: File | undefined) => {
    setError(null);
    if (!file) return;
    if (!PHOTO_TYPES.includes(file.type)) return setError(t('profile.photo.wrongType'));
    if (file.size > PHOTO_MAX) return setError(t('profile.photo.tooLarge'));
    const crop = await cropPhoto(file);
    if (!crop) return;
    setUploading(true);
    try {
      await uploadPhoto(file, crop);
      await changed(t('profile.photo.saved'));
    } catch (failure) {
      setError(photoProblem(failure));
    } finally {
      setUploading(false);
    }
  };

  const colour = async (index: number) => {
    if (busyColour !== null || index === avatar.color) return;
    setError(null);
    setBusyColour(index);
    try {
      await setPhotoColour(index);
      await changed(avatar.hasPhoto ? t('profile.photo.colourSavedBehind') : t('profile.photo.colourSaved'));
    } catch (failure) {
      setError(problem(failure));
    } finally {
      setBusyColour(null);
    }
  };

  return (
    <SettingsGroup title={t('profile.photo.title')} hint={t('profile.photo.hint')}>
      <div class="settings-row profile-photo-row">
        <img class="profile-photo" src={src} alt={t('profile.photo.alt', { name })} width={88} height={88} />
        <div class="profile-photo-actions">
          <input
            ref={picker}
            type="file"
            accept={PHOTO_TYPES.join(',')}
            class="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              const input = event.currentTarget;
              const file = input.files?.[0];
              input.value = '';
              void chosen(file);
            }}
          />
          <Button variant="primary" icon="camera" busy={uploading} onClick={() => picker.current?.click()}>
            {avatar.hasPhoto ? t('profile.photo.replace') : t('profile.photo.upload')}
          </Button>
          {avatar.hasPhoto ? (
            <Button
              variant="ghost"
              icon="trash"
              onClick={async () => {
                setError(null);
                await removePhoto();
                await changed(t('profile.photo.removed'));
              }}
              onError={(failure) => setError(problem(failure))}
            >
              {t('profile.photo.remove')}
            </Button>
          ) : null}
          <p class="settings-hint">{t('profile.photo.rules')}</p>
        </div>
      </div>
      <div class="settings-row">
        <div class="profile-swatches" role="radiogroup" aria-label={t('profile.photo.colour')}>
          <span class="profile-swatches-label" aria-hidden="true">
            {t('profile.photo.colour')}
          </span>
          {avatar.colors.map((hex, index) => (
            <button
              key={hex}
              type="button"
              role="radio"
              class="profile-swatch"
              style={{ '--swatch': hex }}
              aria-checked={index === avatar.color}
              aria-busy={busyColour === index}
              aria-label={t('profile.photo.colourNumber', { number: index + 1 })}
              onClick={() => void colour(index)}
            >
              {index === avatar.color ? <Icon name="check" size={14} /> : null}
            </button>
          ))}
        </div>
        {avatar.hasPhoto ? <p class="settings-hint">{t('profile.photo.colourHint')}</p> : null}
      </div>
      <Outcome error={error} />
    </SettingsGroup>
  );
}

function meterLevel(share: number): string {
  if (share > 90) return ' is-full';
  if (share > 70) return ' is-high';
  return '';
}

function DetailsGroup({ account }: Readonly<{ account: AccountOverview }>) {
  const storage = account.storage;
  const share = storage && storage.quotaBytes > 0 ? Math.min(100, Math.round((storage.usedBytes / storage.quotaBytes) * 100)) : 0;
  return (
    <SettingsGroup
      title={t('profile.details.title')}
      actions={
        account.role === 'admin' ? (
          <Button size="sm" variant="soft" icon="settings" onClick={() => navigate('/admin')}>
            {t('profile.details.openAdmin')}
          </Button>
        ) : undefined
      }
    >
      <dl class="settings-row profile-facts">
        <div>
          <dt>{t('profile.details.username')}</dt>
          <dd>{account.username}</dd>
        </div>
        {account.displayName && account.displayName !== account.username ? (
          <div>
            <dt>{t('profile.details.name')}</dt>
            <dd>{account.displayName}</dd>
          </div>
        ) : null}
        <div>
          <dt>{t('profile.details.role')}</dt>
          <dd>
            <span class={`profile-badge${account.role === 'admin' ? ' is-admin' : ''}`}>{t(`profile.role.${account.role}`)}</span>
          </dd>
        </div>
        {account.createdAt ? (
          <div>
            <dt>{t('profile.details.since')}</dt>
            <dd>{dateText(account.createdAt)}</dd>
          </div>
        ) : null}
        {account.lastLogin ? (
          <div>
            <dt>{t('profile.details.lastSignIn')}</dt>
            <dd>{whenText(account.lastLogin)}</dd>
          </div>
        ) : null}
      </dl>
      {storage ? (
        <div class="settings-row profile-storage">
          <div class="profile-storage-head">
            <span>{t('profile.storage.title')}</span>
            <span>{t('profile.storage.used', { used: formatSize(storage.usedBytes), total: formatSize(storage.quotaBytes), percent: share })}</span>
          </div>
          <div
            class={`profile-meter${meterLevel(share)}`}
            role="meter"
            aria-label={t('profile.storage.title')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={share}
          >
            <span style={{ width: `${share}%` }} />
          </div>
        </div>
      ) : null}
    </SettingsGroup>
  );
}

function InviteGroup() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  useHoldReloads(email.trim() !== '');
  const submit = useSubmitButton();
  const send = async () => {
    setError(null);
    setDone(null);
    const address = email.trim();
    if (!address) {
      setError(t('profile.invite.empty'));
      return;
    }
    try {
      const sent = await nominate(address);
      setEmail('');
      setDone(t('profile.invite.sent', { email: sent.email }));
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };
  return (
    <SettingsGroup title={t('profile.invite.title')} hint={t('profile.invite.hint')}>
      <form class="settings-row profile-inline-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField type="email" label={t('profile.invite.email')} value={email} onValue={setEmail} autoComplete="off" maxLength={320} error={error} />
        <Button ref={submit.ref} variant="secondary" icon="user-plus" onClick={send}>
          {t('profile.invite.send')}
        </Button>
      </form>
      <Outcome error={null} done={done} />
    </SettingsGroup>
  );
}
