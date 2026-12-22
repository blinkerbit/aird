// Mail's small "Encrypt my stored mail" parts, safe to import on first load:
// each renders nothing (and loads nothing) while the e2ee flag is off.
//   <EncryptLock account to cc bcc />   the composer's 🔒 (./ComposeLock, loaded when needed)
//   <EncryptedSearchNote />             near search: encrypted mail is found by subject and people only
//   <EncryptedReaderPart …/>            under an encrypted message (./Extras, loaded when needed)
import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import type { Email } from '../data/types';
import type { SendRecipients } from './hooks';
import { e2eeFlag } from './lib';
import { mailSwitch } from './status';

function useLazy<P>(load: () => Promise<ComponentType<P>>, when: boolean): ComponentType<P> | null {
  const [found, setFound] = useState<ComponentType<P> | null>(null);
  useEffect(() => {
    if (!when || found) return;
    let live = true;
    load().then(
      (component) => live && setFound(() => component),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [when]);
  return found;
}

type LockProps = { readonly account: string } & Omit<SendRecipients, 'drafts'>;

export function EncryptLock(props: Readonly<LockProps>) {
  const on = e2eeFlag() && mailSwitch().value === 'on';
  const Lock = useLazy<LockProps>(() => import('./ComposeLock').then((module) => module.ComposeLock), on);
  return on && Lock ? <Lock {...props} /> : null;
}

export function EncryptedSearchNote() {
  const state = e2eeFlag() ? mailSwitch().value : null;
  if (state !== 'on' && state !== 'used') return null;
  return (
    <p class="mail-e2ee-search-note">
      <Icon name="lock" size={12} />
      <span>{t('mail.e2ee.searchNote')}</span>
    </p>
  );
}

type ExtrasProps = { readonly account: string; readonly email: Email };

export function EncryptedReaderPart(props: Readonly<ExtrasProps>) {
  const Extras = useLazy<ExtrasProps>(() => import('./Extras').then((module) => module.EncryptedExtras), true);
  return Extras ? <Extras {...props} /> : null;
}
