// Share a folder: who has it and with which rights (read only, read & write,
// manage, or custom ones), changed or taken away, and people added from those
// the server lets this person see. Rights are the folder's shareWith (JMAP
// Sharing); nothing changes until Save, and Save can be undone.
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, Select, type ChoiceOption } from '@kit/field';
import { toast } from '@kit/toast';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import {
  loadPrincipals,
  loadSharing,
  presetOf,
  rightsOf,
  setSharing,
  SHARE_RIGHTS,
  type Principal,
  type SharePreset,
  type ShareRight,
  type ShareRights,
} from '../data/folders';
import { mailboxName } from '../data/mailboxes';
import type { Mailbox } from '../data/types';

const PRESET_LABELS: Readonly<Record<SharePreset, MessageKey>> = {
  read: 'mail.share.preset.read',
  write: 'mail.share.preset.write',
  manage: 'mail.share.preset.manage',
  custom: 'mail.share.preset.custom',
};

const RIGHT_LABELS: Readonly<Record<ShareRight, MessageKey>> = {
  mayReadItems: 'mail.share.right.read',
  maySetSeen: 'mail.share.right.seen',
  maySetKeywords: 'mail.share.right.keywords',
  mayAddItems: 'mail.share.right.add',
  mayRemoveItems: 'mail.share.right.remove',
  mayCreateChild: 'mail.share.right.createChild',
  mayRename: 'mail.share.right.rename',
  mayDelete: 'mail.share.right.delete',
  mayShare: 'mail.share.right.share',
};

type Shares = Readonly<Record<string, ShareRights>>;

/** What Save sends: rights that differ, and null for people taken off. */
export function shareChanges(before: Shares, after: Shares): Record<string, ShareRights | null> {
  const changes: Record<string, ShareRights | null> = {};
  for (const id of Object.keys(before)) if (!(id in after)) changes[id] = null;
  for (const [id, rights] of Object.entries(after)) {
    const was = before[id];
    if (!was || SHARE_RIGHTS.some((right) => (was[right] === true) !== (rights[right] === true))) changes[id] = rights;
  }
  return changes;
}

function PersonRights({ who, rights, onChange, onRemove }: Readonly<{ who: string; rights: ShareRights; onChange: (rights: ShareRights) => void; onRemove: () => void }>) {
  const preset = presetOf(rights);
  const [custom, setCustom] = useState(preset === 'custom');
  const shown: SharePreset = custom ? 'custom' : preset;
  const options: ChoiceOption<SharePreset>[] = (['read', 'write', 'manage', 'custom'] as const).map((value) => ({ value, label: t(PRESET_LABELS[value]) }));
  return (
    <li class="mail-share-person">
      <div class="mail-share-row">
        <span class="mail-share-who">{who}</span>
        <Select<SharePreset>
          label={t('mail.share.rightsOf', { name: who })}
          hideLabel
          size="sm"
          options={options}
          value={shown}
          onChange={(value) => {
            setCustom(value === 'custom');
            if (value !== 'custom') onChange(rightsOf(value));
          }}
        />
        <IconButton icon="x" size="sm" label={t('mail.share.remove', { name: who })} onClick={onRemove} />
      </div>
      {shown === 'custom' ? (
        <div class="mail-share-rights" role="group" aria-label={t('mail.share.rightsOf', { name: who })}>
          {SHARE_RIGHTS.map((right) => (
            <Check key={right} size="sm" label={t(RIGHT_LABELS[right])} checked={rights[right] === true} onChange={(on) => onChange({ ...rights, [right]: on })} />
          ))}
        </div>
      ) : null}
    </li>
  );
}

export function ShareDialog({ account, folder, onClose }: Readonly<{ account: string; folder: Mailbox; onClose: () => void }>) {
  const name = mailboxName(folder);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [before, setBefore] = useState<Shares>({});
  const [shares, setShares] = useState<Shares>({});
  const [people, setPeople] = useState<readonly Principal[]>([]);
  const [adding, setAdding] = useState('');
  const [addPreset, setAddPreset] = useState<Exclude<SharePreset, 'custom'>>('read');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const now = await loadSharing(account, folder.id);
        // Everyone this person may see; names for anyone shared with that list leaves out.
        const visible = await loadPrincipals(account, null).catch(() => [] as Principal[]);
        const missing = Object.keys(now).filter((id) => !visible.some((person) => person.id === id));
        const named = await loadPrincipals(account, missing).catch(() => [] as Principal[]);
        if (!live) return;
        setBefore(now);
        setShares(now);
        setPeople([...visible, ...named]);
        setStatus('ready');
      } catch {
        if (live) setStatus('error');
      }
    })();
    return () => {
      live = false;
    };
  }, [account, folder.id]);

  const nameOf = (id: string) => {
    const person = people.find((item) => item.id === id);
    if (!person) return id;
    return person.email && person.email !== person.name ? `${person.name} (${person.email})` : person.name;
  };
  const candidates = people.filter((person) => person.id !== account && !(person.id in shares));
  const changes = shareChanges(before, shares);
  const changed = Object.keys(changes).length > 0;

  const save = async () => {
    setSaving(true);
    try {
      const label = t('mail.share.saved', { name });
      const done = setSharing(account, folder.id, changes, label);
      await done.done;
      const undoChanges = shareChanges(shares, before);
      toast({
        message: label,
        tone: 'success',
        undo: async () => {
          await setSharing(account, folder.id, undoChanges, t('mail.share.undone', { name })).done;
        },
      });
      onClose();
    } catch {
      toast({ message: t('mail.share.failed', { name }), tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  let body;
  if (status === 'loading') body = <p class="mail-share-note" aria-busy="true">{t('mail.share.loading')}</p>;
  else if (status === 'error') body = <p class="mail-share-note" role="alert">{t('mail.share.loadFailed')}</p>;
  else {
    const ids = Object.keys(shares);
    body = (
      <>
        {ids.length ? (
          <ul class="mail-share-list" aria-label={t('mail.share.with')}>
            {ids.map((id) => (
              <PersonRights
                key={id}
                who={nameOf(id)}
                rights={shares[id] ?? {}}
                onChange={(rights) => setShares({ ...shares, [id]: rights })}
                onRemove={() => setShares(Object.fromEntries(Object.entries(shares).filter(([key]) => key !== id)))}
              />
            ))}
          </ul>
        ) : (
          <p class="mail-share-note">{t('mail.share.none')}</p>
        )}
        {candidates.length ? (
          <div class="mail-share-add">
            <Select<string>
              label={t('mail.share.addWho')}
              size="sm"
              options={[{ value: '', label: t('mail.share.pick') }, ...candidates.map((person) => ({ value: person.id, label: nameOf(person.id) }))]}
              value={adding}
              onChange={setAdding}
            />
            <Select<Exclude<SharePreset, 'custom'>>
              label={t('mail.share.addRights')}
              size="sm"
              options={(['read', 'write', 'manage'] as const).map((value) => ({ value, label: t(PRESET_LABELS[value]) }))}
              value={addPreset}
              onChange={setAddPreset}
            />
            <Button
              size="sm"
              icon="user-plus"
              disabled={!adding}
              onClick={() => {
                setShares({ ...shares, [adding]: rightsOf(addPreset) });
                setAdding('');
              }}
            >
              {t('mail.share.add')}
            </Button>
          </div>
        ) : (
          <p class="mail-share-note">{t('mail.share.noDirectory')}</p>
        )}
      </>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('mail.share.title', { name })}
      description={t('mail.share.hint')}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.picker.cancel')}
          </Button>
          <Button variant="primary" busy={saving} disabled={!changed || status !== 'ready'} onClick={() => void save()}>
            {t('mail.share.save')}
          </Button>
        </>
      }
    >
      {body}
    </Dialog>
  );
}
