// Sending identities per account (Identity has no /query in JMAP, so the ids
// come from Identity/get once; the engine then keeps the records current).
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { getEngine } from '@engine';
import { IDENTITY_PROPS } from './props';
import { whereOf, type Identity } from './types';
import { useWatch } from './watch';

const ids = signal<ReadonlyMap<string, readonly string[]>>(new Map());
const asked = new Map<string, Promise<void>>();

export function refreshIdentities(account: string): Promise<void> {
  const pending = getEngine()
    .jmap([['Identity/get', { accountId: account, ids: null, properties: ['id'] }]])
    .then(([result]) => {
      const list = ((result?.list as readonly { id: string }[] | undefined) ?? []).map((item) => item.id);
      ids.value = new Map(ids.value).set(account, list);
    });
  asked.set(account, pending);
  pending.catch(() => asked.delete(account));
  return pending;
}

function ensure(account: string): void {
  if (!asked.has(account)) void refreshIdentities(account).catch(() => undefined);
}

/** The account's identities (empty until loaded). */
export function useIdentities(account: string | null): readonly Identity[] {
  useEffect(() => {
    if (account) ensure(account);
  }, [account]);
  const list = account ? (ids.value.get(account) ?? []) : [];
  useWatch(account ? whereOf(account, 'Identity') : null, list, IDENTITY_PROPS);
  const engine = getEngine();
  return account ? list.map((id) => engine.record<Identity>(whereOf(account, 'Identity'), id).value).filter((item): item is Identity => !!item) : [];
}

/** My addresses on every account, lower case ("me" in lists, reply-all). */
export function myAddresses(): ReadonlySet<string> {
  const engine = getEngine();
  const out = new Set<string>();
  for (const [account, list] of ids.value) {
    for (const id of list) {
      const email = engine.record<Identity>(whereOf(account, 'Identity'), id).value?.email;
      if (email) out.add(email.toLowerCase());
    }
  }
  return out;
}

export function loadIdentitiesFor(accounts: readonly string[]): void {
  accounts.forEach(ensure);
}
