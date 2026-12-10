// Start a group call from a conversation: everyone who has joined (all ticked
// at first), voice or video. Start hands the people to the call engine inside
// the same click, because the engine asks for the microphone and camera there
// (browsers allow that only during the click).
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, RadioGroup } from '@kit/field';
import { EmptyState } from '@kit/states';
import { t } from '@lib/i18n';
import { callsEnabled, startGroupCall, type CallMode } from '@lib/legacy/chat/calls';
import { conversation } from '../../data/store';
import type { DialogBaseProps } from './base';
import { CheckRow, ListPending, personOf, presenceOf, useChatList, whoAmI } from './shared';

type GroupCallProps = DialogBaseProps<undefined> & { readonly convId: string };

export default function GroupCallDialog({ convId, open, onDone, onClosed }: Readonly<GroupCallProps>): JSX.Element {
  const self = whoAmI();
  const status = useChatList();
  const found = conversation(convId);
  const people = (found?.members ?? []).filter((m) => m.accepted !== 0 && m.username !== self);
  const names = people.map((m) => m.username);
  // Everyone until the person changes it (the list may still be loading).
  const [picked, setChosen] = useState<ReadonlySet<string> | null>(null);
  const chosen = picked ?? new Set(names);
  const [mode, setMode] = useState<CallMode>('video');
  const enabled = callsEnabled();
  const close = (): void => onDone(undefined);
  const invitees = names.filter((name) => chosen.has(name));

  const start = (): void => {
    if (!invitees.length || !enabled) return;
    // Synchronously, inside this click: see the note at the top.
    startGroupCall(mode, invitees);
    onDone(undefined);
  };

  const toggle = (name: string, on: boolean): void => {
    const next = new Set(chosen);
    if (on) next.add(name);
    else next.delete(name);
    setChosen(next);
  };

  let body: JSX.Element;
  if (!found && status !== 'ready') {
    body = <ListPending status={status} />;
  } else if (!people.length) {
    body = <EmptyState icon="users" title={t('chat.dialog.callNobody')} body={t('chat.dialog.callNobodyBody')} />;
  } else {
    body = (
      <div class="chat-form">
        <RadioGroup<CallMode>
          label={t('chat.dialog.callMode')}
          value={mode}
          onChange={setMode}
          options={[
            { value: 'video', label: t('chat.dialog.callVideo') },
            { value: 'audio', label: t('chat.dialog.callVoice') },
          ]}
          class="chat-call-mode"
        />
        <fieldset class="chat-pick">
          <legend class="kit-field-label">{t('chat.dialog.callWho')}</legend>
          <Check
            label={t('chat.dialog.everyone', { count: people.length })}
            checked={invitees.length === people.length}
            indeterminate={invitees.length > 0 && invitees.length < people.length}
            onChange={(on) => setChosen(new Set(on ? names : []))}
          />
          <ul class="chat-row-list">
            {people.map((m) => (
              <CheckRow
                key={m.username}
                checked={chosen.has(m.username)}
                onToggle={(on) => toggle(m.username, on)}
                person={personOf(m.username, m.display_name)}
                presence={presenceOf(m.username, m)}
                title={m.display_name || m.username}
                subtitle={`@${m.username}`}
              />
            ))}
          </ul>
        </fieldset>
        {enabled ? null : (
          <p class="chat-settings-note text-fg-warning" role="status">
            {t('chat.dialog.callsOff')}
          </p>
        )}
      </div>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={onClosed}
      title={t('chat.dialog.groupCall')}
      variant="sheet"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon={mode === 'video' ? 'video' : 'phone'} disabled={!invitees.length || !enabled} onClick={start}>
            {t('chat.dialog.startCall', { count: invitees.length })}
          </Button>
        </>
      }
    >
      {body}
    </Dialog>
  );
}
