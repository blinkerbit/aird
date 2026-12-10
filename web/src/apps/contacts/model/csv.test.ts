import { describe, expect, it } from 'vitest';
import { cardName, emailsOf, primaryOrg, primaryTitle, values } from './card';
import { cardsToCsv, csvCards, parseCsv, readCsv, type CsvMapping } from './csv';

describe('CSV import', () => {
  it('reads quoted fields, embedded commas, quotes and line breaks, and finds the delimiter', () => {
    expect(parseCsv('a,"b, c","say ""hi""","two\nlines"\r\n1,2,3,4\n')).toEqual([
      ['a', 'b, c', 'say "hi"', 'two\nlines'],
      ['1', '2', '3', '4'],
    ]);
    expect(parseCsv('Name;Email\nAna;ana@example.com\n')).toEqual([
      ['Name', 'Email'],
      ['Ana', 'ana@example.com'],
    ]);
  });

  it("reads Google Contacts' columns", () => {
    const text = [
      'Name,Given Name,Family Name,Organization 1 - Name,Organization 1 - Title,E-mail 1 - Type,E-mail 1 - Value,E-mail 2 - Type,E-mail 2 - Value,Phone 1 - Type,Phone 1 - Value,Address 1 - Type,Address 1 - Street,Address 1 - City,Address 1 - Postal Code,Address 1 - Country,Birthday,Group Membership,Notes',
      'Priya Nair,Priya,Nair,Client Example Ltd,Lead designer,* Work,priya@client.example,Home,priya@home.example,Mobile,+91 22 5550 0101,Work,12 Marine Drive,Mumbai,400002,India,1990-05-17,Clients ::: * myContacts,Likes tea',
    ].join('\n');
    const data = readCsv(text);
    expect(data.mapping.format).toBe('google');
    const { cards, broken } = csvCards(data);
    expect(broken).toBe(0);
    const [card] = cards;
    expect(cardName(card!)).toBe('Priya Nair');
    expect(primaryOrg(card!)).toBe('Client Example Ltd');
    expect(primaryTitle(card!)).toBe('Lead designer');
    expect(emailsOf(card!)).toEqual(['priya@client.example', 'priya@home.example']);
    expect(values(card!.emails)[0]).toMatchObject({ contexts: { work: true }, pref: 1 });
    expect(values(card!.phones)[0]).toMatchObject({ number: '+91 22 5550 0101', features: { mobile: true } });
    const address = values(card!.addresses)[0];
    expect(address?.contexts).toEqual({ work: true });
    expect(address?.components?.find((part) => part.kind === 'locality')?.value).toBe('Mumbai');
    expect(values(card!.anniversaries)[0]).toMatchObject({ kind: 'birth', date: { year: 1990, month: 5, day: 17 } });
    expect(card!.keywords).toEqual({ Clients: true });
    expect(values(card!.notes)[0]?.note).toBe('Likes tea');
    expect(card!.uid).toMatch(/^urn:uuid:/u);
  });

  it("reads Outlook's columns", () => {
    const text = [
      'First Name,Middle Name,Last Name,Company,Job Title,E-mail Address,E-mail 2 Address,Mobile Phone,Business Phone,Business Fax,Business Street,Business City,Business Postal Code,Business Country/Region,Birthday,Categories',
      'Ben,,Brooks,Harbour Ltd,Editor,ben@harbour.example,,07700 900123,020 7946 0000,020 7946 0001,1 Quay Street,London,EC1A 1BB,United Kingdom,3/9/1985,Press;Friends',
    ].join('\r\n');
    const data = readCsv(text);
    expect(data.mapping.format).toBe('outlook');
    const [card] = csvCards(data).cards;
    expect(cardName(card!)).toBe('Ben Brooks');
    expect(primaryOrg(card!)).toBe('Harbour Ltd');
    expect(emailsOf(card!)).toEqual(['ben@harbour.example']);
    const phones = values(card!.phones);
    expect(phones.find((phone) => phone.features?.mobile)?.number).toBe('07700 900123');
    expect(phones.find((phone) => phone.features?.fax)).toMatchObject({ number: '020 7946 0001', contexts: { work: true } });
    expect(values(card!.addresses)[0]?.components?.find((part) => part.kind === 'postcode')?.value).toBe('EC1A 1BB');
    expect(values(card!.anniversaries)[0]?.date).toMatchObject({ year: 1985, month: 3, day: 9 });
  });

  it('uses a mapping chosen by hand and skips empty rows', () => {
    const data = readCsv('Who,Mail,Firm\nCleo Chen,cleo@studio.example,Studio Ltd\n,,\n');
    expect(data.mapping.format).toBe('generic');
    const mapping: CsvMapping = { format: 'generic', columns: [{ field: 'fullName' }, { field: 'email', slot: 'column-1' }, { field: 'company' }] };
    const { cards } = csvCards(data, mapping);
    expect(cards).toHaveLength(1);
    expect(cardName(cards[0]!)).toBe('Cleo Chen');
    expect(emailsOf(cards[0]!)).toEqual(['cleo@studio.example']);
    expect(primaryOrg(cards[0]!)).toBe('Studio Ltd');
  });
});

describe('CSV export', () => {
  it('writes Google-style columns that import back', () => {
    const text = cardsToCsv([
      {
        name: { full: 'Priya Nair', components: [{ kind: 'given', value: 'Priya' }, { kind: 'surname', value: 'Nair' }] },
        emails: { e1: { address: 'priya@client.example', contexts: { work: true } }, e2: { address: 'priya@home.example', contexts: { private: true } } },
        phones: { p1: { number: '+91 22 5550 0101', features: { mobile: true } } },
        organizations: { o1: { name: 'Client Example Ltd' } },
        titles: { t1: { name: 'Lead designer' } },
        anniversaries: { d1: { kind: 'birth', date: { month: 5, day: 17 } } },
        notes: { n1: { note: 'Likes tea, "strong"' } },
        keywords: { Clients: true },
      },
      { name: { full: 'Ben Brooks' }, emails: { e1: { address: 'ben@harbour.example' } } },
    ]);
    const data = readCsv(text);
    expect(data.mapping.format).toBe('google');
    const { cards } = csvCards(data);
    expect(cards.map((card) => cardName(card))).toEqual(['Priya Nair', 'Ben Brooks']);
    const [priya] = cards;
    expect(emailsOf(priya!)).toEqual(['priya@client.example', 'priya@home.example']);
    expect(values(priya!.phones)[0]).toMatchObject({ number: '+91 22 5550 0101', features: { mobile: true } });
    expect(primaryTitle(priya!)).toBe('Lead designer');
    expect(values(priya!.anniversaries)[0]?.date).toMatchObject({ month: 5, day: 17 });
    expect(values(priya!.notes)[0]?.note).toBe('Likes tea, "strong"');
    expect(priya!.keywords).toEqual({ Clients: true });
  });
});
