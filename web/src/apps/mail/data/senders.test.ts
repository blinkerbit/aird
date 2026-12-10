// Blocked and safe senders (Stalwart's x:BlockedSender and x:SafeSender),
// against the in-memory JMAP server, and how the settings page reads what's typed.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import type { FakeJmap } from '@engine/testing';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { startTestEngine } from '@engine/testing';
import { StalwartJmap } from './stalwart.testing';
import { parseEntries } from '../settings/pages/senders';
import { loadSession } from './accounts';
import { addSenders, readSenders, removeSenders, senderLists } from './senders';

describe('what the page takes', () => {
  it('reads addresses and domains, written either way, and names what it cannot read', () => {
    expect(parseEntries('Ana@Example.com, @spam.test; deals.shop.example\nana@example.com')).toEqual({ good: ['ana@example.com', '@spam.test', '@deals.shop.example'], bad: [] });
    expect(parseEntries('bad@@x.com localhost a@b @')).toEqual({ good: [], bad: ['bad@@x.com', 'localhost', 'a@b'] });
  });
});

describe('the lists', () => {
  let fake: FakeJmap;

  beforeEach(async () => {
    fake = new StalwartJmap();
    startTestEngine({ server: fake });
    await loadSession();
    senderLists.value = new Map();
  });

  afterEach(() => stopEngine());

  const byName = (a: string, b: string) => a.localeCompare(b);
  const addresses = (type: string) => fake.all(type).map((item) => String(item.address)).sort(byName);

  it('adds each entry once, in lower case, and takes it off again', async () => {
    await addSenders('x:BlockedSender', fake.accountId, ['Spam@Bad.example', '@bad.example', ' spam@bad.example ', '']);
    expect(addresses('x:BlockedSender')).toEqual(['@bad.example', 'spam@bad.example']);
    const sent = fake.requests.length;
    await addSenders('x:BlockedSender', fake.accountId, ['SPAM@bad.example']);
    expect(fake.requests).toHaveLength(sent);
    const listed = senderLists.value.get(`x:BlockedSender\n${fake.accountId}`) ?? [];
    expect(listed.map((item) => item.address).sort(byName)).toEqual(['@bad.example', 'spam@bad.example']);
    const domain = listed.find((item) => item.address === '@bad.example');
    await removeSenders('x:BlockedSender', fake.accountId, [String(domain?.id)]);
    expect(addresses('x:BlockedSender')).toEqual(['spam@bad.example']);
    expect((senderLists.value.get(`x:BlockedSender\n${fake.accountId}`) ?? []).map((item) => item.address)).toEqual(['spam@bad.example']);
  });

  it('keeps the safe list apart from the blocked one, and says why the server refused an entry', async () => {
    await addSenders('x:SafeSender', fake.accountId, ['friend@example.org']);
    expect(addresses('x:SafeSender')).toEqual(['friend@example.org']);
    expect(addresses('x:BlockedSender')).toEqual([]);
    expect(await readSenders('x:BlockedSender', fake.accountId)).toHaveLength(0);
    fake.refuse('x:SafeSender', 's0', 'invalidProperties', 'Not an address');
    await expect(addSenders('x:SafeSender', fake.accountId, ['other@example.org'])).rejects.toThrow('Not an address');
    expect(addresses('x:SafeSender')).toEqual(['friend@example.org']);
  });
});
