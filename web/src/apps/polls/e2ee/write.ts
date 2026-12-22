// Writing an end-to-end poll: the question and every option's label are
// sealed before they reach the engine, and what the server can't read from
// the question any more comes beside it: `mentions` (usernames named),
// `refs` (references used) and, when it names people, `push` (the words their
// notification shows, sealed). A new end-to-end poll first claims its id, makes
// the space's first key, and only then seals and creates.
import type { ChangeHandle, ChangeOutcome } from '@engine';
import { findTokens } from '@lib/refs/parse';
import { t } from '@shell';
import { keysOn, optionField, pollSpace, QUESTION_FIELD, remember } from './sealed';

type Props = Readonly<Record<string, unknown>>;

export class NoKeys extends Error {
  constructor() {
    super('polls: this device has no keys for the poll');
  }
}

export function deferred(start: Promise<ChangeHandle>): ChangeHandle {
  let inner: ChangeHandle | null = null;
  const ready = start.then((handle) => (inner = handle));
  return {
    get id() {
      return inner?.id ?? '';
    },
    queued: ready.then((handle) => handle.queued),
    done: ready.then((handle): Promise<ChangeOutcome> => handle.done),
    undo: () => ready.then((handle) => handle.undo()),
  };
}

const chains = new Map<string, Promise<unknown>>();

export function inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(work, work);
  chains.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

export function namedIn(text: string): { mentions: string[]; refs: { kind: string; name: string }[] } {
  const mentions: string[] = [];
  const refs: { kind: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const token of findTokens(text)) {
    const key = `${token.kind}:${token.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (token.kind === 'person') mentions.push(token.name);
    refs.push({ kind: token.kind, name: token.name });
  }
  return { mentions, refs };
}

/** The question and option labels sealed for `pollId` (other fields as they are). */
export async function sealPoll(pollId: string, props: Props): Promise<Props> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const handle = lib.space(pollSpace(pollId));
  const out: Record<string, unknown> = { ...props };
  if (typeof props['question'] === 'string') {
    const question = props['question'];
    const sealed = await handle.seal(QUESTION_FIELD, question);
    remember(sealed, question);
    out['question'] = sealed;
    const named = namedIn(question);
    Object.assign(out, named);
    if (named.mentions.length) out['push'] = await handle.sealPush({ title: t('polls.e2ee.pushTitle'), body: question, url: `/polls?id=${encodeURIComponent(pollId)}` });
  }
  if (Array.isArray(props['options'])) {
    out['options'] = await Promise.all(
      (props['options'] as readonly { id: string; label: string }[]).map(async (option) => {
        const sealed = await handle.seal(optionField(option.id), option.label);
        remember(sealed, option.label);
        // Only the label is sealed: a time poll's slot (startsAt, endsAt) stays plain.
        return { ...option, label: sealed };
      }),
    );
  }
  return out;
}

/** Whether a new poll is made end-to-end: keys on this device, and private. */
export async function startsSealed(props: Props): Promise<boolean> {
  if (props['visibility'] !== 'private') return false;
  return (await keysOn()) !== null;
}

export async function sealedCreate(props: Props, claim: () => Promise<string>): Promise<Props> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const id = await claim();
  if (!(await lib.space(pollSpace(id)).ensure())) throw new NoKeys();
  return { ...(await sealPoll(id, props)), id, visibility: 'private' };
}
