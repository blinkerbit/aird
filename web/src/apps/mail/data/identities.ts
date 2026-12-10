// Sending identities per account. The engine lists them like any other type
// (Identity/get with ids:null, since JMAP has no Identity/query) and keeps them
// current; the Mail screen renders one IdentityLoader per account and the rest
// of Mail reads what it published.
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { getEngine, useQuery } from '@engine';
import { IDENTITY_PROPS } from './props';
import { whereOf, type Identity } from './types';

/** Account → its identities, in the server's order. */
export const identitiesByAccount = signal<ReadonlyMap<string, readonly Identity[]>>(new Map());

/** Renders nothing: keeps one account's identities in identitiesByAccount. */
export function IdentityLoader({ account }: Readonly<{ account: string }>) {
  const query = useQuery({ ...whereOf(account, 'Identity'), properties: IDENTITY_PROPS });
  const engine = getEngine();
  const list = query.ids
    .filter((id): id is string => !!id)
    .map((id) => engine.record<Identity>(whereOf(account, 'Identity'), id).value)
    .filter((item): item is Identity => !!item);
  // Everything the composer uses: a change to any of it re-publishes the list.
  const fingerprint = JSON.stringify(list.map((item) => [item.id, item.email, item.name, item.replyTo, item.bcc, item.textSignature, item.htmlSignature, item.mayDelete]));
  useEffect(() => {
    identitiesByAccount.value = new Map(identitiesByAccount.value).set(account, list);
  }, [account, fingerprint]);
  useEffect(
    () => () => {
      const next = new Map(identitiesByAccount.value);
      next.delete(account);
      identitiesByAccount.value = next;
    },
    [account],
  );
  return null;
}

/** The account's identities (empty until loaded). */
export function useIdentities(account: string | null): readonly Identity[] {
  return account ? (identitiesByAccount.value.get(account) ?? []) : [];
}

/** My addresses on every account, lower case ("me" in lists, reply-all). */
export function myAddresses(): ReadonlySet<string> {
  const out = new Set<string>();
  for (const list of identitiesByAccount.value.values()) {
    for (const identity of list) if (identity.email) out.add(identity.email.toLowerCase());
  }
  return out;
}
