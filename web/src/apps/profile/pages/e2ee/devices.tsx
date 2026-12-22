// Devices that can open your encrypted things: name, browser or app, when
// and how each was approved, last seen and roughly where. This one is marked.
// A name can be changed; Remove signs that device out and cuts it off (your
// other devices then change your keys in the background). "Approve a device"
// opens the scanner for a new device's code.
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, openDialog, promptDialog } from '@kit/dialog';
import { e2eeErrorText } from '@kit/e2ee';
import type { E2EELib } from '@kit/e2ee/lib';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { signOut, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { agoText, dateText } from '../common';
import { loadDevices, renameDevice, type KeyDevice } from './api';
import { ApproveDeviceDialog } from './approve-device';

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

export function deviceIcon(device: Pick<KeyDevice, 'platform' | 'name'>): string {
  return device.platform === 'android' || /phone|android|ipad|mobile/i.test(device.name) ? 'smartphone' : 'laptop';
}

/** "Approved 3 Dec 2026 by Firefox on Linux", "… with your recovery kit". */
export function approvedText(device: KeyDevice, all: readonly KeyDevice[]): string {
  const when = dateText(iso(device.approvedAt));
  const by = device.approvedBy ?? '';
  if (by.startsWith('self:')) {
    const kind = by.slice('self:'.length);
    const how = ['recovery', 'passphrase', 'passkey', 'setup'].includes(kind) ? t(`keys.card.devices.with.${kind}`) : t('keys.card.devices.with.self');
    return when ? t('keys.card.devices.approvedHow', { when, how }) : how;
  }
  // Approved through admin recovery: the person sees a plain approval (docs/e2ee-admin-recovery-plan.md, wording).
  if (by.startsWith('admin:')) return when ? t('keys.card.devices.approvedOn', { when }) : '';
  const other = all.find((item) => item.id === by);
  if (other) return when ? t('keys.card.devices.approvedBy', { when, name: other.name }) : t('keys.card.devices.by', { name: other.name });
  return when ? t('keys.card.devices.approvedOn', { when }) : '';
}

function platformText(device: KeyDevice): string {
  if (device.platform === 'android') return t('keys.card.devices.android');
  if (device.platform === 'web') return t('keys.card.devices.browser');
  return device.platform;
}

export function DevicesGroup({ lib }: Readonly<{ lib: E2EELib }>) {
  const deviceId = lib.e2ee.deviceId.value;
  const [items, setItems] = useState<readonly KeyDevice[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    loadDevices(lib).then(setItems, () => setFailed(true));
  };
  useEffect(load, [deviceId]);

  const isThis = (device: KeyDevice) => device.this === true || device.id === deviceId;

  const rename = async (device: KeyDevice) => {
    const name = await promptDialog({
      title: t('keys.card.devices.renameTitle'),
      label: t('keys.card.devices.name'),
      value: device.name,
      confirmLabel: t('keys.card.devices.save'),
      validate: (text) => {
        if (!text.trim()) return t('keys.card.devices.nameEmpty');
        return text.trim().length > 60 ? t('keys.card.devices.nameLong') : null;
      },
    });
    if (name === null || name.trim() === device.name) return;
    await renameDevice(lib, device.id, name.trim());
    setItems((list) => list?.map((item) => (item.id === device.id ? { ...item, name: name.trim() } : item)) ?? null);
    markSaved();
  };

  const remove = async (device: KeyDevice) => {
    const here = isThis(device);
    const ok = await confirmDialog({
      title: t('keys.card.devices.removeTitle', { name: device.name }),
      body: here ? t('keys.card.devices.removeThisBody') : t('keys.card.devices.removeBody'),
      confirmLabel: t('keys.card.devices.remove'),
      danger: true,
    });
    if (!ok) return;
    await lib.removeDevice(device.id);
    if (here) {
      await signOut();
      return;
    }
    setItems((list) => list?.filter((item) => item.id !== device.id) ?? null);
    markSaved();
    toast({ message: t('keys.card.devices.removed', { name: device.name }), tone: 'success' });
  };

  const approveOne = async () => {
    const approved = await openDialog<string>((slot) => <ApproveDeviceDialog lib={lib} slot={slot} />);
    if (approved) {
      toast({ message: t('keys.card.approve.approved', { name: approved }), tone: 'success' });
      markSaved();
      load();
    }
  };

  let body;
  if (failed) body = <ErrorState title={t('keys.card.devices.loadFailed')} onRetry={load} />;
  else if (!items) body = <Skeleton lines={3} />;
  else if (!items.length) body = <EmptyState icon="laptop" title={t('keys.card.devices.none')} />;
  else {
    body = (
      <ul class="settings-list e2ee-devices">
        {items.map((device) => {
          const here = isThis(device);
          const pending = device.state === 'pending';
          const sub = [
            platformText(device),
            pending ? t('keys.card.devices.pending') : approvedText(device, items),
            device.lastSeen && !here ? t('keys.card.devices.lastSeen', { when: agoText(iso(device.lastSeen)) }) : '',
            device.place ?? '',
          ].filter(Boolean);
          return (
            <li key={device.id} class={`settings-item${here ? ' is-current' : ''}${pending ? ' is-pending' : ''}`}>
              <Icon name={deviceIcon(device)} size={22} />
              <div class="settings-item-main">
                <span class="e2ee-device-name">
                  {device.name}
                  {here ? <span class="profile-badge is-current">{t('keys.card.devices.this')}</span> : null}
                  {pending ? <span class="profile-badge e2ee-pending-badge">{t('keys.card.devices.waiting')}</span> : null}
                </span>
                <span class="settings-item-sub">{sub.join(' · ')}</span>
              </div>
              <IconButton icon="pencil" label={t('keys.card.devices.rename', { name: device.name })} onClick={() => rename(device)} onError={(failure) => toast({ message: e2eeErrorText(failure), tone: 'error' })} />
              <Button size="sm" variant="ghost" icon="trash" onClick={() => remove(device)} onError={(failure) => toast({ message: e2eeErrorText(failure), tone: 'error' })}>
                {t('keys.card.devices.remove')}
              </Button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <SettingsGroup
      title={t('keys.card.devices.title')}
      hint={t('keys.card.devices.hint')}
      actions={
        <Button size="sm" variant="soft" icon="scan-qr-code" onClick={approveOne}>
          {t('keys.card.approve.open')}
        </Button>
      }
    >
      {body}
    </SettingsGroup>
  );
}
