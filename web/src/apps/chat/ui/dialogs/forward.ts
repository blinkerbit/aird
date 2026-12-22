// Forwarding messages, as the old page did: a plain message goes as it is; an
// encrypted one is re-encrypted for each chat with that chat's key (the text
// shown here), and one that didn't decrypt on this device can't go.
import { encryptText } from '@lib/legacy/chat/e2e';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import { isEncrypted, textOf } from '../../data/decrypt';
import { ensureKey, SendError } from '../../data/send';
import { afterForward } from '../../data/access';
import { conversation, me, thread } from '../../data/store';
import type { SealedBody } from '../../data/api';
import { e2eeFlag, isV2Message } from '../../e2ee/state';
import { reportUses } from '../../data/uses';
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

/**
 * An end-to-end chat (flag on) gets version 2: the text, and a version 2
 * message's files and card. Files go only between end-to-end chats. Null:
 * seal the old way.
 */
async function sealEndToEnd(m: Message, id: string, body: string): Promise<SealedBody | null> {
  if (!e2eeFlag()) return null;
  const e2ee = await import('../../e2ee/send');
  const target = await e2ee.usesV2(conversation(id), id, me.value);
  if (!target) {
    if (e2ee.hasSealedFiles(m)) throw new Error(t('chat.e2ee.forwardPlain'));
    return null;
  }
  if (!isV2Message(m) && (m.metadata?.attachments?.length ?? 0) > 0) throw new Error(t('chat.e2ee.forwardIntoE2E'));
  return (await e2ee.sealForward(id, m, body)).e2e;
}

/** Encrypt the shown text for each chat; chats whose key can't be had fail. A plain message stays plain for chats that aren't end to end. */
async function seal(m: Message, targets: readonly string[], fail: Fail): Promise<{ ready: string[]; sealed: Record<string, SealedBody> }> {
  const plain = !isEncrypted(m);
  const body = plain ? m.body : textOf(m).body;
  const ready: string[] = [];
  const sealed: Record<string, SealedBody> = {};
  for (const id of targets) {
    try {
      const v2 = await sealEndToEnd(m, id, body);
      if (v2) {
        sealed[id] = v2;
        ready.push(id);
        continue;
      }
      if (plain) {
        ready.push(id);
        continue;
      }
      await ensureKey(id);
      sealed[id] = await encryptText(id, body);
      ready.push(id);
    } catch (error) {
      fail(id, keyError(error));
    }
  }
  return { ready, sealed };
}

/**
 * The copies that arrived: "Linked from" for each (that gives nobody access),
 * and whatever the forwarder owns is asked about again for each chat it went to.
 */
function landed(body: string, results: readonly { conversation_id: string; ok: boolean; error?: string; message_id?: string }[], fail: Fail): void {
  const sent: string[] = [];
  for (const result of results) {
    if (!result.ok) fail(result.conversation_id, result.error || t('chat.dialog.notSent'));
    else if (result.message_id) {
      sent.push(result.conversation_id);
      void reportUses(result.conversation_id, result.message_id, body);
    }
  }
  if (sent.length) void afterForward(body, sent, me.value);
}

/** Whether the copies need sealing: the message is encrypted, or (flag on) a target is end to end. */
function needsSealing(m: Message, targets: readonly string[]): boolean {
  if (isEncrypted(m)) return true;
  return e2eeFlag() && targets.some((id) => conversation(id)?.e2ee === 'e2e');
}

async function forwardOne(sourceId: string, m: Message, targets: readonly string[], fail: Fail): Promise<void> {
  let ready: readonly string[] = targets;
  let sealed: Record<string, SealedBody> | undefined;
  if (needsSealing(m, targets)) {
    const why = isEncrypted(m) ? undecrypted(m) : null;
    if (why) {
      for (const id of targets) fail(id, why);
      return;
    }
    ({ ready, sealed } = await seal(m, targets, fail));
    if (!ready.length) return;
  }
  try {
    const out = await chatApi.forward(sourceId, m.id, ready, sealed && Object.keys(sealed).length ? sealed : undefined);
    landed(textOf(m).body, out.results, fail);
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
