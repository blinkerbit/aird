// What the people of a chat may open of what a message refers to
// (docs/references-plan.md "Access questions"). Picking a reference asks, in
// the kit's words:
//
// * a list, poll or meeting some of them can't open: "Give people here
//   access?". In a chat that means linking it to the chat, as before (it shows
//   on the shelf and the chat's people can open it). Without an answer (the
//   question wasn't needed or couldn't be asked) the message links it as
//   always; "No" keeps it unlinked. A line ($$list/line) links its list only on Yes.
// * your own email, event or file: "Let people here see it?". Yes shares a
//   read-only copy with the chat (POST /api/refs/shares, the chat as place).
//   In an end-to-end chat the copy is sealed to the chat's key, its copied
//   attachments encrypted (../e2ee/share).
//
// Nothing is linked or shared until the message is sent (a draft gives no
// access). A forwarded message gives none either: if the one forwarding owns
// an item, they're asked again for the chat it goes to.
import type { RefAccessAnswer, RefOption, RefPlace, RefToken, ResolvedRef } from '@contracts/refs';
import { accessQuestions, isCancel } from '@kit/ref';
import { toast } from '@kit/toast';
import { shareRef } from '@lib/refs/api';
import { refKey } from '@lib/refs/parse';
import { kindDef, mintName } from '@lib/refs/registry';
import { resolveNow } from '@lib/refs/resolve';
import { t } from '@shell';
import { chatApi } from './api';
import { linkMentionTokens, linkToken } from './collab';
import { upsertPin } from './refs';
import { acceptedMembers } from './decrypt';
import { conversation, patchConversation } from './store';
import { CHAT_PLACE, messageRefs } from './uses';
import { e2eeFlag, isE2EChat } from '../e2ee/state';

/** The answers given while writing one message, by refKey (the last answer counts). */
export type RefAnswers = ReadonlyMap<string, RefAccessAnswer>;

/** A chat as a place for the access questions. `onAnswer` keeps the answer (acted on at send); without it, they're acted on at once. */
export function chatPlace(convId: string, onAnswer?: (answer: RefAccessAnswer) => void): RefPlace {
  return {
    kind: CHAT_PLACE,
    id: convId,
    title: conversation(convId)?.title ?? '',
    people: () => acceptedMembers(conversation(convId)?.members ?? []),
    // The server decides who may share a list or poll (organizer, or a list marked forwardable).
    canShare: () => true,
    ...(onAnswer ? { onAnswer } : {}),
  };
}

/** The server refused a plain copy: the chat is end to end (422 plain_rejected). */
function refusedPlain(error: unknown): boolean {
  const e = error as { status?: unknown; code?: unknown; body?: { error?: unknown } } | null;
  return e?.status === 422 || e?.code === 'plain_rejected' || e?.body?.error === 'plain_rejected';
}

/** A copy to share: sealed for an end-to-end chat (flag on; a file's share only points at it). */
async function shareBody(convId: string, token: RefToken, snapshot: unknown, files: readonly unknown[] | undefined, sealed: boolean): Promise<{ snapshot: unknown; files?: readonly unknown[] }> {
  if (!sealed || token.kind === 'file') return { snapshot, ...(files ? { files } : {}) };
  const { sealShare } = await import('../e2ee/share');
  return sealShare(convId, token, snapshot, files);
}

/** Share your own email, event or file with the chat: a read-only copy (the section's snapshot). */
export async function shareWithChat(convId: string, option: RefOption, token: RefToken): Promise<boolean> {
  const def = await kindDef(token.kind);
  if (!def?.snapshot) return false;
  try {
    const snapshot = await def.snapshot(option);
    const files = def.shareFiles ? await def.shareFiles(option) : undefined;
    const place = { kind: CHAT_PLACE, id: convId };
    const e2e = e2eeFlag() && isE2EChat(conversation(convId) ?? { id: convId });
    try {
      await shareRef({ token, place, ...(await shareBody(convId, token, snapshot, files, e2e)) });
    } catch (error) {
      // The chat became end to end since the list was loaded: seal it and try once more.
      if (e2e || !e2eeFlag() || !refusedPlain(error)) throw error;
      patchConversation(convId, { e2ee: 'e2e' });
      await shareRef({ token, place, ...(await shareBody(convId, token, snapshot, files, true)) });
    }
    return true;
  } catch {
    toast({ message: t('chat.refs.shareFailed', { title: option.title }), tone: 'error' });
    return false;
  }
}

/** Act on the answer to one question for this chat. */
async function act(convId: string, answer: RefAccessAnswer): Promise<void> {
  if (!answer.yes) return;
  const { token, option } = answer;
  if (answer.question === 'share') {
    await shareWithChat(convId, option, token);
    return;
  }
  if (token.kind === 'line') await linkToken(convId, 'list', token.name.split('/')[0] ?? '');
  else if (token.kind === 'list' || token.kind === 'poll' || token.kind === 'meet') await linkToken(convId, token.kind, token.name);
}

/**
 * Before a message goes: link its lists, polls and meetings to the chat (not
 * those answered "No"), and share what was answered "Yes" to. Only answers for
 * references still in the text count.
 */
export async function beforeSend(convId: string, body: string, answers: RefAnswers = new Map()): Promise<void> {
  const present = new Set(messageRefs(body).map(refKey));
  const kept = [...answers.entries()].filter(([key]) => present.has(key));
  const refused = new Set(kept.filter(([, answer]) => answer.question === 'access' && !answer.yes).map(([key]) => key));
  await linkMentionTokens(convId, body, refused);
  for (const [, answer] of kept) {
    // Lists, polls and meetings were linked above; a line's list and the shares are done here.
    if (answer.question === 'access' && answer.token.kind !== 'line') continue;
    await act(convId, answer);
  }
}

/** An option for a reference that was only read (a forwarded message's), from what it resolves to. */
function optionOf(token: RefToken, entry: ResolvedRef): RefOption {
  return {
    kind: token.kind,
    id: entry.entity?.id ?? token.name,
    ...(entry.entity?.accountId ? { accountId: entry.entity.accountId } : {}),
    title: entry.title || token.name,
    name: token.name,
    personal: token.kind === 'mail' || token.kind === 'event' || token.kind === 'file',
  };
}

/**
 * A message was forwarded to `targets`: for each of its references the
 * forwarder owns, ask again for each chat (and act at once: it's sent).
 */
export async function afterForward(body: string, targets: readonly string[], me: string): Promise<void> {
  const tokens = messageRefs(body).filter((token) => token.kind !== 'person' && token.kind !== 'group' && token.kind !== 'tag');
  if (!tokens.length || !targets.length || !me) return;
  let answers: readonly ResolvedRef[];
  try {
    answers = await resolveNow(tokens);
  } catch {
    return;
  }
  for (const [at, token] of tokens.entries()) {
    const entry = answers[at];
    if (!entry || entry.state !== 'ok' || (entry.owner ?? '') !== me) continue;
    const option = optionOf(token, entry);
    for (const convId of targets) await accessQuestions(chatPlace(convId, (answer) => void act(convId, answer)), option, token);
  }
}

const PERSONAL = new Set(['mail', 'event', 'file']);

/**
 * Pin something to the chat's shelf. A list, poll or meeting is linked (its
 * people get access, as before). Your own email, event or file: "Let people
 * here see it?" first (Yes shares a read-only copy with the chat), then it's
 * pinned; on No it's pinned all the same, and the others see who can open it.
 * Returns whether it's on the shelf.
 */
export async function pinToShelf(convId: string, option: RefOption): Promise<boolean> {
  let name: string;
  try {
    name = await mintName(option);
  } catch (error) {
    if (!isCancel(error)) toast({ message: t('chat.refs.pickFailed'), tone: 'error' });
    return false;
  }
  const token: RefToken = { kind: option.kind, name };
  if (token.kind === 'list' || token.kind === 'poll' || token.kind === 'meet') {
    const ref = await linkToken(convId, token.kind, token.name);
    if (!ref) toast({ message: t('chat.shelf.pinFailed', { title: option.title }), tone: 'error' });
    return ref !== null;
  }
  if (!PERSONAL.has(token.kind)) return false;
  let answer: RefAccessAnswer | null = null;
  await accessQuestions(
    chatPlace(convId, (given) => {
      answer = given;
    }),
    option,
    token,
  );
  const given = answer as RefAccessAnswer | null;
  if (given?.yes) await shareWithChat(convId, option, token);
  try {
    const data = await chatApi.addPin(convId, { kind: token.kind, name: token.name });
    upsertPin(convId, data.pin);
    return true;
  } catch {
    toast({ message: t('chat.shelf.pinFailed', { title: option.title }), tone: 'error' });
    return false;
  }
}
