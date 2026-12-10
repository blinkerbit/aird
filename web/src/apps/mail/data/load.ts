// Loading records on demand (for actions that need data no screen shows yet):
// through the engine, so they land in the cache and every view stays in step.
import { EngineError, getEngine } from '@engine';
import type { DataRecord, Where } from '@engine';
import { t } from '@shell';
import { MEMBER_PROPS } from './props';
import type { Email, Thread } from './types';
import { whereOf } from './types';

/** Wait until the engine has these records with at least these properties, then read them. */
export async function loadRecords<T extends DataRecord>(where: Where, ids: readonly string[], properties?: readonly string[]): Promise<Map<string, T>> {
  const engine = getEngine();
  const unique = [...new Set(ids)];
  const out = new Map<string, T>();
  if (!unique.length) return out;
  const watch = engine.watch(where, unique, properties);
  try {
    await new Promise<void>((resolve, reject) => {
      let stop: (() => void) | null = null;
      let settled = false;
      const finish = (error: EngineError | null) => {
        if (settled) return;
        settled = true;
        queueMicrotask(() => stop?.());
        if (error) reject(error);
        else resolve();
      };
      stop = watch.state.subscribe((state) => {
        if (state.status === 'ready') finish(null);
        else if (state.status === 'error') finish(EngineError.fromInfo(state.error ?? { code: 'internal', message: t('mail.list.failed') }));
      });
      if (settled) stop();
    });
    for (const id of unique) {
      const record = engine.record<T>(where, id).value;
      if (record) out.set(id, record);
    }
    return out;
  } finally {
    watch.close();
  }
}

export interface Conversation {
  readonly threadId: string;
  /** Messages of the conversation, oldest first. */
  readonly emails: readonly Email[];
}

/** The conversations these listed messages belong to, with their messages. */
export async function loadConversations(account: string, rows: readonly Email[]): Promise<Conversation[]> {
  const threadIds = [...new Set(rows.map((row) => row.threadId).filter((id): id is string => !!id))];
  const threads = await loadRecords<Thread>(whereOf(account, 'Thread'), threadIds);
  const emailIds = [...threads.values()].flatMap((thread) => thread.emailIds ?? []);
  const emails = await loadRecords<Email>(whereOf(account, 'Email'), emailIds, MEMBER_PROPS);
  const out: Conversation[] = [];
  for (const threadId of threadIds) {
    const ids = threads.get(threadId)?.emailIds ?? [];
    const list = ids.map((id) => emails.get(id)).filter((email): email is Email => !!email);
    out.push({ threadId, emails: list });
  }
  // A row whose thread couldn't be read still stands for itself.
  for (const row of rows) {
    if (!row.threadId || !threads.has(row.threadId)) out.push({ threadId: row.threadId ?? row.id, emails: [row] });
  }
  return out;
}
