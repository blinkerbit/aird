// Other sections' actions Mail offers on one message: "Add to list" (Lists)
// in the reader's message menu and the list's row menu. They show only once
// their section's actions are loaded, and the shell loads those only for
// people who may use that section; then only when they apply (one email).
import { useEffect } from 'preact/hooks';
import { ensureAction, getAction, runAction } from '@actions';
import type { ActionContext } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import type { MenuEntry } from '@kit/menu';
import { t } from '@shell';
import { whereOf, type Email } from '../data/types';
import { refsFor, splitKey } from './context';

/** Offered on a message, from other sections. */
export const ELSEWHERE: readonly string[] = ['lists.addTo'];

/** One email as actions get it: its account, and its subject as the title (a line's text in Lists); no title while the subject isn't known. */
export function emailRef(account: string, id: string, subject?: string | null): EntityRef {
  const ref: EntityRef = { kind: 'mail.email', id, accountId: account };
  if (subject === undefined) return ref;
  return { ...ref, title: (subject ?? '').trim() || t('mail.list.noSubject') };
}

/** The subject the engine already has for a listed message, if it has it. */
function knownSubject(account: string, id: string): string | null | undefined {
  try {
    return getEngine().record<Email>(whereOf(account, 'Email'), id).value?.subject;
  } catch {
    return undefined;
  }
}

/** The refs for these rows ("account\nid" keys), titled with the subjects loaded. */
export function titledRefs(keys: readonly string[]): EntityRef[] {
  return keys.map((key) => {
    const { account, id } = splitKey(key);
    return emailRef(account, id, knownSubject(account, id));
  });
}

/** Selections up to this size carry their subjects (bigger ones, "select all", don't need them). */
const TITLED_MAX = 100;

/** The action context's refs for these rows: titled when there are few. */
export function selectionRefs(keys: readonly string[]): EntityRef[] {
  return keys.length <= TITLED_MAX ? titledRefs(keys) : refsFor(keys);
}

/** The subjects selectionRefs would use, as one string: read while rendering, so the selection follows them as they load. */
export function subjectsKey(keys: readonly string[]): string {
  if (keys.length > TITLED_MAX) return '';
  return keys
    .map((key) => {
      const { account, id } = splitKey(key);
      return knownSubject(account, id) ?? '';
    })
    .join('\n');
}

/** Load the other sections' actions Mail offers (once; nothing for a section the person can't use). */
export function useElsewhere(): void {
  useEffect(() => {
    for (const id of ELSEWHERE) void ensureAction(id);
  }, []);
}

/** Menu entries for the other sections' actions that apply here. */
export function elsewhereEntries(ctx: ActionContext): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const id of ELSEWHERE) {
    const def = getAction(id);
    if (!def) continue;
    let applies = false;
    try {
      applies = def.when(ctx);
    } catch {
      applies = false;
    }
    if (applies) entries.push({ id, label: t(def.label), icon: def.icon, run: () => void runAction(def, ctx) });
  }
  return entries;
}
