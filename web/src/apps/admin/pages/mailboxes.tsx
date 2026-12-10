// Shared mailboxes (support@, office@): who may use each, and making or
// deleting one. Only Aird makes mailboxes: people's own come with their
// account, and this page checks an address is free before making it.
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { addMember, createMailbox, deleteMailbox, loadMailboxes, removeMember, type Mailboxes, type SharedMailbox } from '../api';
import { attempt, codeText, dateText, Outcome, toastProblem, useSubmitButton, Warning } from '../common';

export function MailboxesPage() {
  const [data, setData] = useState<Mailboxes | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadMailboxes().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.mailboxes.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={8} />;
  if (!data.configured) {
    return <EmptyState icon="inbox" title={t('admin.mailboxes.off')} body={t('admin.mailboxes.offBody')} />;
  }

  return (
    <>
      <SettingsGroup title={t('admin.mailboxes.title')} hint={t('admin.mailboxes.hint', { domain: data.domain })}>
        {data.reachable ? null : <Warning>{t('admin.mailboxes.unreachable')}</Warning>}
        {data.shared.length ? null : <p class="settings-row settings-hint">{t('admin.mailboxes.none')}</p>}
      </SettingsGroup>
      {data.shared.map((box) => (
        <MailboxCard key={box.address} box={box} onChanged={setData} onDeleted={load} />
      ))}
      <CreateForm data={data} onMade={load} />
    </>
  );
}

const STATE_ICON: Readonly<Record<string, string>> = { ok: 'circle-check', 'not-on-server': 'warning', 'no-mailbox': 'circle-alert', unknown: 'circle-help' };

function MailboxCard({ box, onChanged, onDeleted }: Readonly<{ box: SharedMailbox; onChanged: (data: Mailboxes) => void; onDeleted: () => void }>) {
  const [adding, setAdding] = useState(box.candidates[0]?.username ?? '');
  return (
    <SettingsGroup
      title={box.name || box.address}
      hint={[box.address, box.usage, box.createdAt ? t('admin.mailboxes.madeBy', { name: box.createdBy, date: dateText(box.createdAt) }) : ''].filter(Boolean).join(' · ')}
      actions={
        <Button
          size="sm"
          variant="ghost"
          icon="trash"
          onClick={async () => {
            const typed = await promptDialog({
              title: t('admin.mailboxes.deleteTitle', { address: box.address }),
              body: t('admin.mailboxes.deleteBody'),
              label: t('admin.mailboxes.deleteLabel', { address: box.address }),
              confirmLabel: t('admin.mailboxes.delete'),
              validate: (text) => (text.trim().toLowerCase() === box.address ? null : t('admin.mailboxes.deleteMismatch')),
            });
            if (typed === null) return;
            await deleteMailbox(box.address, typed.trim().toLowerCase());
            markSaved();
            toast({ message: t('admin.mailboxes.deleted', { address: box.address }), tone: 'success' });
            onDeleted();
          }}
          onError={toastProblem}
        >
          {t('admin.mailboxes.delete')}
        </Button>
      }
    >
      {box.missing ? <Warning>{t('admin.mailboxes.missing')}</Warning> : null}
      <ul class="settings-list">
        {box.members.map((member) => (
          <li key={member.username} class="settings-item">
            <Icon name={STATE_ICON[member.state] ?? 'circle-help'} size={18} class={`admin-state-${member.state}`} />
            <div class="settings-item-main">
              <span>{member.username}</span>
              <span class="settings-item-sub">{t(`admin.mailboxes.state.${member.state}`)}</span>
            </div>
            {member.state === 'not-on-server' ? (
              <Button
                size="sm"
                variant="soft"
                icon="refresh"
                title={t('admin.mailboxes.fixHint')}
                onClick={async () => {
                  onChanged(await addMember(box.address, member.username));
                  markSaved();
                }}
                onError={toastProblem}
              >
                {t('admin.mailboxes.fix')}
              </Button>
            ) : null}
            <IconButton
              icon="x"
              variant="ghost"
              size="sm"
              label={t('admin.mailboxes.removeMember', { name: member.username })}
              onClick={async () => {
                onChanged(await removeMember(box.address, member.username));
                markSaved();
              }}
              onError={toastProblem}
            />
          </li>
        ))}
      </ul>
      {box.members.length ? null : <p class="settings-row settings-hint">{t('admin.mailboxes.noMembers')}</p>}
      {box.candidates.length ? (
        <div class="settings-row admin-inline-form">
          <Select label={t('admin.mailboxes.addMember')} value={adding} onChange={setAdding} options={box.candidates.map((person) => ({ value: person.username, label: `${person.username} (${person.address})` }))} />
          <Button
            variant="secondary"
            icon="plus"
            onClick={async () => {
              onChanged(await addMember(box.address, adding));
              markSaved();
            }}
            onError={toastProblem}
          >
            {t('admin.mailboxes.add')}
          </Button>
        </div>
      ) : null}
    </SettingsGroup>
  );
}

function CreateForm({ data, onMade }: Readonly<{ data: Mailboxes; onMade: () => void }>) {
  const [local, setLocal] = useState('');
  const [name, setName] = useState('');
  const [members, setMembers] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const make = () =>
    attempt(setError, async () => {
      setDone(null);
      const made = await createMailbox(local.trim().toLowerCase(), name.trim(), members);
      const failed = made.failed.map((item) => `${item.username}: ${codeText(item.reason) ?? t('admin.error.failed')}`);
      setDone(failed.length ? t('admin.mailboxes.madeSome', { address: made.address, failed: failed.join('; ') }) : t('admin.mailboxes.made', { address: made.address }));
      setLocal('');
      setName('');
      setMembers([]);
      markSaved();
      onMade();
    });
  return (
    <SettingsGroup title={t('admin.mailboxes.newTitle')} hint={t('admin.mailboxes.newHint')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField
          label={t('admin.mailboxes.address')}
          value={local}
          onValue={setLocal}
          maxLength={64}
          autoComplete="off"
          trailing={<span class="admin-suffix">@{data.domain}</span>}
          hint={t('admin.mailboxes.addressHint')}
        />
        <TextField label={t('admin.mailboxes.name')} value={name} onValue={setName} maxLength={200} placeholder={t('admin.mailboxes.namePlaceholder')} />
        {data.people.length ? (
          <fieldset class="admin-checks">
            <legend>{t('admin.mailboxes.members')}</legend>
            {data.people.map((person) => (
              <Check
                key={person.username}
                label={person.username}
                description={person.address}
                checked={members.includes(person.username)}
                onChange={(on) => setMembers(on ? [...members, person.username] : members.filter((other) => other !== person.username))}
              />
            ))}
          </fieldset>
        ) : null}
        <Outcome error={error} done={done} />
        <div class="admin-form-foot">
          <Button ref={submit.ref} variant="primary" icon="plus" onClick={make} disabled={!local.trim()}>
            {t('admin.mailboxes.make')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}
