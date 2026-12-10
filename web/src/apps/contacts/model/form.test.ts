import { describe, expect, it } from 'vitest';
import { addressLayout } from './address';
import type { Card } from './card';
import { facetsOf, matchesFilter, NO_FILTER } from './filters';
import { cardFromForm, emptyAddress, emptyRow, formErrors, formFromCard } from './form';
import { diffCard } from './patch';

const priya: Card = {
  id: 'e',
  uid: 'u-e',
  '@type': 'Card',
  version: '1.0',
  addressBookIds: { b: true },
  name: { full: 'Priya Nair', components: [{ kind: 'given', value: 'Priya' }, { kind: 'surname', value: 'Nair' }], isOrdered: true },
  emails: { e1: { address: 'priya@client.example', contexts: { work: true }, pref: 1 } },
  phones: { p1: { number: '+91 22 5550 0101', features: { voice: true } } },
  organizations: { o1: { name: 'Client Example Ltd' } },
  cryptoKeys: { k1: { uri: 'https://keys.example/priya.asc' } },
  'example.com:custom': { kept: true },
};

describe('the editor form', () => {
  it('keeps every field the form does not show when saving', () => {
    const form = formFromCard(priya, 'b');
    expect(form.given).toBe('Priya');
    expect(form.company).toBe('Client Example Ltd');
    const after = cardFromForm({ ...form, jobTitle: 'Lead designer', phones: [...form.phones, { ...emptyRow('work'), value: '+91 22 5550 0202' }] }, priya);
    expect(after.cryptoKeys).toEqual(priya.cryptoKeys);
    expect(after['example.com:custom']).toEqual({ kept: true });
    expect(after.emails).toEqual(priya.emails);
    const patch = diffCard(priya, after);
    expect(patch).toEqual({
      titles: { t1: { kind: 'title', name: 'Lead designer' } },
      'phones/p2': { number: '+91 22 5550 0202', contexts: { work: true } },
    });
  });

  it('rewrites the display name from the name parts only while it followed them', () => {
    const form = formFromCard(priya, 'b');
    expect(cardFromForm({ ...form, surname: 'Nair-Shah' }, priya).name?.full).toBe('Priya Nair-Shah');
    const custom: Card = { ...priya, name: { ...priya.name, full: 'Dr Priya' } };
    expect(cardFromForm({ ...formFromCard(custom, 'b'), surname: 'Nair-Shah' }, custom).name?.full).toBe('Dr Priya');
  });

  it('changes the kind of an entry only when the person picked a new one', () => {
    const form = formFromCard(priya, 'b');
    const phone = form.phones[0]!;
    expect(phone.kind).toBe('other');
    const kept = cardFromForm({ ...form, phones: [{ ...phone, value: '+91 22 5550 0199' }] }, priya);
    expect(kept.phones?.p1).toEqual({ number: '+91 22 5550 0199', features: { voice: true } });
    const relabelled = cardFromForm({ ...form, phones: [{ ...phone, kind: 'custom', label: 'Studio', kindTouched: true }] }, priya);
    expect(relabelled.phones?.p1).toEqual({ number: '+91 22 5550 0101', label: 'Studio' });
  });

  it('makes a new organisation card, an address in its country and dates without a year', () => {
    const form = { ...formFromCard(null, 'b'), org: true, full: 'The Weekly Harbour', fullTouched: true, birthday: { month: 3, day: 9 } };
    const address = { ...emptyAddress('IN'), fields: { street: '12 Marine Drive', extra: '', locality: 'Mumbai', region: 'Maharashtra', postcode: '400002', country: 'India' } };
    const card = cardFromForm({ ...form, addresses: [address] }, null);
    expect(card.kind).toBe('org');
    expect(card.name?.full).toBe('The Weekly Harbour');
    expect(card.addressBookIds).toEqual({ b: true });
    expect(Object.values(card.addresses ?? {})[0]).toMatchObject({ countryCode: 'IN', contexts: { private: true } });
    expect(Object.values(card.anniversaries ?? {})[0]).toEqual({ kind: 'birth', date: { '@type': 'PartialDate', month: 3, day: 9 } });
  });

  it('asks for a name, an email or a phone, and checks emails', () => {
    const empty = formFromCard(null, 'b');
    expect(formErrors(empty, { nameNeeded: 'needed' }).name).toBe('needed');
    const bad = { ...empty, emails: [{ ...emptyRow('work'), value: 'not an address' }] };
    expect([...formErrors(bad, { nameNeeded: 'needed' }).emails]).toEqual([0]);
  });

  it('lays addresses out the way each country writes them', () => {
    expect(addressLayout('US').flat()).toEqual(expect.arrayContaining(['street', 'locality', 'region', 'postcode']));
    const germany = addressLayout('DE');
    const line = germany.find((fields) => fields.includes('postcode'));
    expect(line?.indexOf('postcode')).toBeLessThan(line?.indexOf('locality') ?? -1);
  });
});

describe('list filters', () => {
  const ben: Card = { id: 'b', name: { full: 'Ben Brooks' }, emails: { e1: { address: 'ben@harbour.example' } }, titles: { t1: { name: 'Editor' } }, organizations: { o1: { name: 'Harbour Ltd' } }, keywords: { Press: true } };
  const cleo: Card = { id: 'c', name: { full: 'Cleo Chen' }, anniversaries: { d1: { kind: 'birth', date: { month: 3, day: 9 } } }, addresses: { a1: { components: [{ kind: 'locality', value: 'Lisbon' }] } } };

  it('matches search words in names, emails and numbers, and every facet', () => {
    expect(matchesFilter(priya, { ...NO_FILTER, text: 'pri nair' }, null)).toBe(true);
    expect(matchesFilter(priya, { ...NO_FILTER, text: '5550 0101' }, null)).toBe(true);
    expect(matchesFilter(ben, { ...NO_FILTER, company: 'harbour ltd' }, null)).toBe(true);
    expect(matchesFilter(ben, { ...NO_FILTER, domain: 'harbour.example', title: 'Editor' }, null)).toBe(true);
    expect(matchesFilter(cleo, { ...NO_FILTER, birthdayMonth: 3, location: 'Lisbon' }, null)).toBe(true);
    expect(matchesFilter(cleo, { ...NO_FILTER, has: ['email'] }, null)).toBe(false);
    expect(matchesFilter(ben, { ...NO_FILTER, category: 'Press' }, null)).toBe(true);
    expect(matchesFilter(ben, NO_FILTER, new Set(['someone-else']))).toBe(false);
    expect(matchesFilter(priya, { ...NO_FILTER, book: 'b' }, null)).toBe(true);
  });

  it('offers the values contacts have, most common first', () => {
    const facets = facetsOf([priya, ben, cleo], 'en');
    expect(facets.companies.map((facet) => facet.value)).toEqual(['Client Example Ltd', 'Harbour Ltd']);
    expect(facets.months).toEqual([{ value: '3', count: 1 }]);
    expect(facets.locations.map((facet) => facet.value)).toEqual(['Lisbon']);
    expect(facets.categories).toEqual([{ value: 'Press', count: 1 }]);
  });
});
