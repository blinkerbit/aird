import { describe, expect, it } from 'vitest';
import type { Card } from './card';
import { findDuplicates, mergeCards } from './dedupe';
import { planImport } from './importing';
import { diffCard } from './patch';

const cards: Card[] = [
  { id: 'a', uid: 'u-a', name: { full: 'Priya Nair' }, emails: { e1: { address: 'priya@client.example' } } },
  { id: 'b', uid: 'u-b', name: { full: 'P. Nair' }, emails: { e1: { address: 'PRIYA@client.example' } }, phones: { p1: { number: '+91 22 5550 0101' } }, organizations: { o1: { name: 'Client Example Ltd' } } },
  { id: 'c', uid: 'u-c', name: { full: 'Priya N' }, phones: { p1: { number: '022 5550 0101' } } },
  { id: 'd', uid: 'u-d', name: { full: 'Ben Brooks' }, emails: { e1: { address: 'ben@harbour.example' } } },
  { id: 'e', uid: 'u-e', name: { full: 'Ben Brooks' } },
  { id: 'f', uid: 'u-f', name: { full: 'Cleo Chen' } },
  { id: 'g', uid: 'u-g', kind: 'group', name: { full: 'Ben Brooks' } },
];

describe('duplicates', () => {
  it('finds cards that share an email, a phone or a full name, most complete first, and never groups', () => {
    const sets = findDuplicates(cards);
    expect(sets).toHaveLength(2);
    const [priya, ben] = sets;
    expect(priya?.ids[0]).toBe('b');
    expect([...(priya?.ids ?? [])].sort((x, y) => x.localeCompare(y))).toEqual(['a', 'b', 'c']);
    expect(priya?.reasons).toEqual(expect.arrayContaining(['email', 'phone']));
    expect([...(ben?.ids ?? [])].sort((x, y) => x.localeCompare(y))).toEqual(['d', 'e']);
    expect(ben?.reasons).toEqual(['name']);
  });

  it('merges into the first card, keeping its fields and adding what the others had', () => {
    const merged = mergeCards([
      { uid: 'u-a', name: { full: 'Priya Nair' }, emails: { e1: { address: 'priya@client.example' } }, keywords: { Clients: true } },
      { uid: 'u-b', name: { full: 'P. Nair' }, emails: { e1: { address: 'priya@client.example' }, e2: { address: 'priya@home.example' } }, phones: { p1: { number: '+91 22 5550 0101' } }, keywords: { VIP: true }, notes: { n1: { note: 'Likes tea' } } },
    ]);
    expect(merged.uid).toBe('u-a');
    expect(merged.name).toEqual({ full: 'Priya Nair' });
    expect(Object.values(merged.emails ?? {}).map((email) => email.address)).toEqual(['priya@client.example', 'priya@home.example']);
    expect(Object.values(merged.phones ?? {}).map((phone) => phone.number)).toEqual(['+91 22 5550 0101']);
    expect(merged.keywords).toEqual({ Clients: true, VIP: true });
    expect(Object.values(merged.notes ?? {}).map((note) => note.note)).toEqual(['Likes tea']);
  });
});

describe('import plan', () => {
  const existing: Card[] = [{ id: 'a', uid: 'u-a', name: { full: 'Priya Nair' }, emails: { e1: { address: 'priya@client.example' } } }];
  const incoming = [
    { uid: 'other', name: { full: 'Priya Nair' }, emails: { e1: { address: 'priya@client.example' } }, titles: { t1: { name: 'Lead designer' } } },
    { name: { full: 'Ben Brooks' }, emails: { e1: { address: 'ben@harbour.example' } } },
  ];

  it('skips contacts you already have', () => {
    const plan = planImport(existing, incoming, 'skip');
    expect(plan.create.map((card) => card.name?.full)).toEqual(['Ben Brooks']);
    expect(plan.update).toEqual([]);
    expect(plan.skipped).toBe(1);
  });

  it('updates them with what the file adds, without changing what they have', () => {
    const plan = planImport(existing, incoming, 'update');
    expect(plan.create).toHaveLength(1);
    expect(plan.update).toHaveLength(1);
    expect(plan.update[0]?.id).toBe('a');
    expect(plan.update[0]?.patch).toMatchObject({ titles: { t1: { name: 'Lead designer' } } });
    expect(plan.update[0]?.patch).not.toHaveProperty('uid');
    expect(plan.update[0]?.patch).not.toHaveProperty('name');
  });

  it('adds them anyway when asked', () => {
    const plan = planImport(existing, incoming, 'add');
    expect(plan.create).toHaveLength(2);
    expect(plan.skipped).toBe(0);
  });
});

describe('edit patches', () => {
  it('sends only what changed, one level into maps, and null for what was removed', () => {
    const before: Card = {
      id: 'a',
      uid: 'u-a',
      name: { full: 'Priya Nair' },
      emails: { e1: { address: 'priya@client.example' }, e2: { address: 'old@example.com' } },
      titles: { t1: { name: 'Designer' } },
      'x-vendor': { kept: true },
    };
    const after = { ...before, emails: { e1: { address: 'priya@client.example' } }, titles: { t1: { name: 'Lead designer' } }, phones: { p1: { number: '+91 22 5550 0101' } } };
    expect(diffCard(before, after)).toEqual({
      'emails/e2': null,
      'titles/t1': { name: 'Lead designer' },
      phones: { p1: { number: '+91 22 5550 0101' } },
    });
  });
});
