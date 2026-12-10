// Forwarding messages, as the old page did: a plain message goes as it is; an
// encrypted one is re-encrypted for each chat with that chat's key (the text
// shown here), and one that didn't decrypt on this device can't go.
import { encryptText, type Envelope } from '@lib/legacy/chat/e2e';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import { isEncrypted, textOf } from '../../data/decrypt';
import { ensureKey, SendError } from '../../data/send';
import { thread } from '../../data/store';
import type { Message } from '../../data/types';
import type { Outcome } from './base';
import { errorText } from './shared';

/** The server forwards to at most 20 chats at once. */
export const MAX_TARGETS = 20;

type Fail = (conversationId: string, error: string) => void;

function keyError(error: unknown): string {
  if (error instanceof SendError) return t(error.reason === 'no-crypto' ? 'chat.dialog.noCrypto' : 'chat.dialog.noKey');
  return errorText(error);
}

/** Why an encrypted message can't be forwarded yet, or null when it can. */
function undecrypted(m: Message): string | null {
  const shown = textOf(m);
  if (shown.state === 'failed') return t('chat.dialog.forwardUndecrypted');
  if (shown.state === 'waiting') return t('chat.dialog.forwardWaiting');
  return null;
}

/** Encrypt the shown text for each chat; chats whose key can't be had fail. */
async function seal(m: Message, targets: readonly string[], fail: Fail): Promise<{ ready: string[]; sealed: Record<string, Envelope> }> {
  const body = textOf(m).body;
  const ready: string[] = [];
  const sealed: Record<string, Envelope> = {};
  for (const id of targets) {
    try {
      await ensureKey(id);
      sealed[id] = await encryptText(id, body);
      ready.push(id);
    } catch (error) {
      fail(id, keyError(error));
    }
  }
  return { ready, sealed };
}

async function forwardOne(sourceId: string, m: Message, targets: readonly string[], fail: Fail): Promise<void> {
  let ready: readonly string[] = targets;
  let sealed: Record<string, Envelope> | undefined;
  if (isEncrypted(m)) {
    const why = undecrypted(m);
    if (why) {
      for (const id of targets) fail(id, why);
      return;
    }
    ({ ready, sealed } = await seal(m, targets, fail));
    if (!ready.length) return;
  }
  try {
    const out = await chatApi.forward(sourceId, m.id, ready, sealed);
    for (const result of out.results) {
      if (!result.ok) fail(result.conversation_id, result.error || t('chat.dialog.notSent'));
    }
  } catch (error) {
    for (const id of ready) fail(id, errorText(error));
  }
}

/**
 * Forward each message (in order) to every target. A chat counts as sent only
 * when every message reached it; otherwise it keeps the first error.
 */
export async function forwardMessages(sourceId: string, messageIds: readonly string[], targets: readonly string[]): Promise<Map<string, Outcome>> {
  const outcomes = new Map<string, Outcome>(targets.map((id) => [id, { ok: true }]));
  const fail: Fail = (id, error) => {
    if (outcomes.get(id)?.ok !== false) outcomes.set(id, { ok: false, error });
  };
  const loaded = thread(sourceId).messages.value;
  for (const messageId of messageIds) {
    const message = loaded.find((m) => m.id === messageId);
    if (message) await forwardOne(sourceId, message, targets, fail);
    else for (const id of targets) fail(id, t('chat.dialog.forwardMissing'));
  }
  return outcomes;
}
