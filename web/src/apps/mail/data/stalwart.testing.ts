// For tests: the fake server shaped like Stalwart behind Aird's gateway. Its own
// methods' capability (urn:stalwart:jmap) is listed under each account and in
// the primary accounts, but not in the session's capabilities (asked of the
// staging server, 2026-12-10), so Mail's x: calls take the route stalwart.ts
// takes on the real one.
import { CAPABILITIES } from '@engine';
import type { JmapSession } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap } from '@engine/testing';

export class StalwartJmap extends FakeJmap {
  override session(): JmapSession {
    const base = super.session();
    const cap = CAPABILITIES.stalwart;
    const accounts = Object.fromEntries(Object.entries(base.accounts).map(([id, account]) => [id, { ...account, accountCapabilities: { ...account.accountCapabilities, [cap]: {} } }]));
    return { ...base, accounts, primaryAccounts: { ...base.primaryAccounts, [cap]: this.accountId } };
  }
}
