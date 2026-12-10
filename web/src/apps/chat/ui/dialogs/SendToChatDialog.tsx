// Share items from other sections (a meeting, a poll, a list) into up to 20
// chats: each lands on the chat's shelf of linked items (POST …/refs). Like
// forwarding, failed chats stay ticked with their error, ready to try again.
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { EntityRef } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import { REF_KINDS } from '../../data/ref-kinds';
import type { DialogBaseProps, Outcome } from './base';
import { ConversationPicker } from './ConversationPicker';
import { MAX_TARGETS } from './forward';
import { errorText } from './shared';

type SendProps = DialogBaseProps<number> & { readonly refs: readonly EntityRef[] };

interface ChatRefInput {
  readonly kind: string;
  readonly id: string;
}

function usableRefs(refs: readonly EntityRef[]): ChatRefInput[] {
  return refs.flatMap((ref) => {
    const kind = REF_KINDS[ref.kind];
    return kind ? [{ kind, id: ref.id }] : [];
  });
}

async function sendTo(conversationId: string, refs: readonly ChatRefInput[]): Promise<Outcome> {
  try {
    for (const ref of refs) await chatApi.addRef(conversationId, ref);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

export default function SendToChatDialog({ refs, open, onDone, onClosed }: Readonly<SendProps>): JSX.Element {
  const usable = usableRefs(refs);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome> | null>(null);
  const [busy, setBusy] = useState(false);
  const sentCount = (map: ReadonlyMap<string, Outcome> | null): number => [...(map?.values() ?? [])].filter((outcome) => outcome.ok).length;
  const close = (): void => onDone(sentCount(outcomes));
  const what = refs.map((ref) => ref.title || ref.id).join(', ');

  const send = async (): Promise<void> => {
    setBusy(true);
    const result = new Map<string, Outcome>();
    try {
      for (const id of chosen) result.set(id, await sendTo(id, usable));
    } finally {
      setBusy(false);
    }
    const merged = new Map([...(outcomes ?? []), ...result]);
    const failed = [...result].filter(([, outcome]) => !outcome.ok).map(([id]) => id);
    if (!failed.length) {
      const count = sentCount(merged);
      toast({ message: t('chat.dialog.sendDone', { count }), tone: 'success' });
      onDone(count);
      return;
    }
    setOutcomes(merged);
    setChosen(new Set(failed));
    throw new Error(t('chat.dialog.forwardSome', { count: failed.length }));
  };

  let body: JSX.Element;
  if (usable.length) {
    body = <ConversationPicker chosen={chosen} onChosen={setChosen} max={MAX_TARGETS} outcomes={outcomes} busy={busy} />;
  } else {
    body = <EmptyState icon="warning" title={t('chat.dialog.sendUnsupported')} body={t('chat.dialog.sendUnsupportedBody')} />;
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={onClosed}
      title={t('chat.dialog.sendTitle')}
      description={what ? t('chat.dialog.sendWhat', { what }) : undefined}
      variant="sheet"
      dismissable={!busy}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            {outcomes ? t('chat.dialog.done') : t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="send" busy={busy} disabled={!chosen.size || !usable.length} onClick={send}>
            {outcomes ? t('core.action.retry') : t('chat.dialog.send')}
          </Button>
        </>
      }
    >
      {body}
    </Dialog>
  );
}
