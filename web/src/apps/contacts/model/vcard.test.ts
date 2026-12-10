import { describe, expect, it } from 'vitest';
import { cardName, emailsOf, photoOf, primaryOrg, primaryTitle, values, type CardDraft } from './card';
import { cardsToVcf, cardToVcard, decodeFile, parseVcards } from './vcard';

function one(text: string): CardDraft {
  const { cards } = parseVcards(text);
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

describe('vCard import', () => {
  it('reads vCard 2.1 with quoted-printable and a charset', () => {
    const card = one(
      [
        'BEGIN:VCARD',
        'VERSION:2.1',
        'N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen;;;',
        'FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen M=C3=BCller',
        'TEL;CELL;PREF:+49 30 1234567',
        'TEL;WORK;FAX:+49 30 7654321',
        'EMAIL;INTERNET;HOME:juergen@example.de',
        'ADR;WORK;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:;;Stra=C3=9Fe 1=0D=0A=',
        'Hinterhaus;Berlin;;10115;Deutschland',
        'NOTE;ENCODING=QUOTED-PRINTABLE:Line one=0D=0ALine two',
        'END:VCARD',
      ].join('\r\n'),
    );
    expect(cardName(card)).toBe('Jürgen Müller');
    const phones = values(card.phones);
    expect(phones[0]).toMatchObject({ number: '+49 30 1234567', features: { mobile: true } });
    expect(phones.find((phone) => phone.features?.fax)).toMatchObject({ number: '+49 30 7654321', contexts: { work: true } });
    expect(emailsOf(card)).toEqual(['juergen@example.de']);
    const address = values(card.addresses)[0];
    expect(address?.contexts).toEqual({ work: true });
    expect(address?.components?.find((part) => part.kind === 'locality')?.value).toBe('Berlin');
    expect(address?.components?.some((part) => part.value.includes('Straße 1'))).toBe(true);
    expect(values(card.notes)[0]?.note).toBe('Line one\nLine two');
  });

  it('reads vCard 3.0 with folded lines, escapes, an organisation and categories', () => {
    const card = one(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'FN:Priya Nair',
        'N:Nair;Priya;;;',
        'ORG:Client Example Ltd;Design',
        'TITLE:Lead designer',
        'EMAIL;TYPE=INTERNET,WORK,PREF:priya@client.example',
        'NOTE:Met at the conference\\, likes tea\\nCall after 10',
        'CATEGORIES:Clients,VIP',
        'URL:https://client.example/priya',
        'BDAY:1990-05-17',
        'X-SOCIALPROFILE;TYPE=twitter:https://twitter.com/pri',
        ' yanair',
        'END:VCARD',
      ].join('\r\n'),
    );
    expect(cardName(card)).toBe('Priya Nair');
    expect(primaryOrg(card)).toBe('Client Example Ltd');
    expect(values(card.organizations)[0]?.units?.[0]?.name).toBe('Design');
    expect(primaryTitle(card)).toBe('Lead designer');
    expect(values(card.emails)[0]).toMatchObject({ address: 'priya@client.example', contexts: { work: true }, pref: 1 });
    expect(values(card.notes)[0]?.note).toBe('Met at the conference, likes tea\nCall after 10');
    expect(card.keywords).toEqual({ Clients: true, VIP: true });
    expect(values(card.links)[0]?.uri).toBe('https://client.example/priya');
    expect(values(card.anniversaries)[0]).toMatchObject({ kind: 'birth', date: { year: 1990, month: 5, day: 17 } });
    expect(values(card.onlineServices)[0]?.uri).toBe('https://twitter.com/priyanair');
  });

  it('reads vCard 4.0 with kinds, groups, members, pronouns and keys', () => {
    const { cards } = parseVcards(
      [
        'BEGIN:VCARD',
        'VERSION:4.0',
        'UID:urn:uuid:11111111-1111-4111-8111-111111111111',
        'FN:Ben Brooks',
        'N:Brooks;Ben;;;',
        'PRONOUNS:he/him',
        'TEL;VALUE=uri;TYPE="voice,cell";PREF=1:tel:+1-555-555-0100',
        'RELATED;TYPE=spouse:urn:uuid:22222222-2222-4222-8222-222222222222',
        'LANG;PREF=1:en',
        'END:VCARD',
        'BEGIN:VCARD',
        'VERSION:4.0',
        'KIND:group',
        'FN:Book club',
        'MEMBER:urn:uuid:11111111-1111-4111-8111-111111111111',
        'END:VCARD',
      ].join('\r\n'),
    );
    expect(cards).toHaveLength(2);
    const [ben, group] = cards;
    expect(ben?.uid).toBe('urn:uuid:11111111-1111-4111-8111-111111111111');
    expect(values(ben?.speakToAs?.pronouns)[0]?.pronouns).toBe('he/him');
    expect(values(ben?.phones)[0]).toMatchObject({ number: '+1-555-555-0100', features: { mobile: true, voice: true }, pref: 1 });
    expect(ben?.relatedTo?.['urn:uuid:22222222-2222-4222-8222-222222222222']?.relation).toEqual({ spouse: true });
    expect(values(ben?.preferredLanguages)[0]?.language).toBe('en');
    expect(group?.kind).toBe('group');
    expect(group?.members).toEqual({ 'urn:uuid:11111111-1111-4111-8111-111111111111': true });
  });

  it("reads Apple's labels, dates without a year and organisation cards", () => {
    const { cards } = parseVcards(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'N:Chen;Cleo;;;',
        'FN:Cleo Chen',
        'BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-09',
        'item1.TEL:+44 20 7946 0000',
        'item1.X-ABLabel:_$!<HomeFAX>!$_',
        'item2.EMAIL;type=INTERNET:cleo@studio.example',
        'item2.X-ABLabel:Studio',
        'item3.X-ABDATE;type=pref:2015-06-20',
        'item3.X-ABLabel:_$!<Anniversary>!$_',
        'item4.X-ABRELATEDNAMES:Dan Chen',
        'item4.X-ABLabel:_$!<Brother>!$_',
        'END:VCARD',
        'BEGIN:VCARD',
        'VERSION:3.0',
        'FN:The Weekly Harbour',
        'ORG:The Weekly Harbour;',
        'X-ABShowAs:COMPANY',
        'END:VCARD',
      ].join('\n'),
    );
    const [cleo, harbour] = cards;
    expect(values(cleo?.anniversaries).find((date) => date.kind === 'birth')?.date).toEqual({ '@type': 'PartialDate', month: 3, day: 9 });
    expect(values(cleo?.phones)[0]?.label).toBe('HomeFAX');
    expect(values(cleo?.emails)[0]).toMatchObject({ address: 'cleo@studio.example', label: 'Studio' });
    expect(values(cleo?.anniversaries).find((date) => date.kind !== 'birth')).toMatchObject({ date: { year: 2015, month: 6, day: 20 } });
    expect(Object.values(cleo?.relatedTo ?? {})[0]).toBeDefined();
    expect(harbour?.kind).toBe('org');
  });

  it("reads Android's exports with base64 photos and custom types", () => {
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const card = one(
      [
        'BEGIN:VCARD',
        'VERSION:2.1',
        'N:Admin;Adam;;;',
        'FN:Adam Admin',
        'TEL;X-Assistant:+91 80 4000 1000',
        'EMAIL;X-Personal:adam@home.example',
        `PHOTO;ENCODING=BASE64;PNG:${pixel.slice(0, 40)}`,
        ` ${pixel.slice(40)}`,
        '',
        'END:VCARD',
      ].join('\r\n'),
    );
    expect(cardName(card)).toBe('Adam Admin');
    expect(values(card.phones)[0]?.number).toBe('+91 80 4000 1000');
    expect(emailsOf(card)).toEqual(['adam@home.example']);
    expect(photoOf(card)?.uri).toBe(`data:image/png;base64,${pixel}`);
  });

  it('counts broken cards and decodes Windows-1252 files', () => {
    const latin = new Uint8Array([...new TextEncoder().encode('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Jos'), 0xe9, ...new TextEncoder().encode('\r\nEND:VCARD\r\nBEGIN:VCARD\r\nVERSION:3.0\r\n')]);
    const text = decodeFile(latin);
    expect(text).toContain('José');
    const parsed = parseVcards(text);
    expect(parsed.cards.map((card) => cardName(card))).toEqual(['José']);
  });
});

describe('vCard export', () => {
  const card: CardDraft = {
    '@type': 'Card',
    version: '1.0',
    uid: 'urn:uuid:33333333-3333-4333-8333-333333333333',
    name: { full: 'Priya Nair', components: [{ kind: 'given', value: 'Priya' }, { kind: 'surname', value: 'Nair' }], isOrdered: true },
    emails: { e1: { address: 'priya@client.example', contexts: { work: true }, pref: 1 } },
    phones: { p1: { number: '+91 22 5550 0101', features: { mobile: true } } },
    organizations: { o1: { name: 'Client Example Ltd', units: [{ name: 'Design' }] } },
    titles: { t1: { name: 'Lead designer' } },
    addresses: {
      a1: {
        contexts: { work: true },
        countryCode: 'IN',
        components: [
          { kind: 'number', value: '12' },
          { kind: 'name', value: 'Marine Drive' },
          { kind: 'locality', value: 'Mumbai' },
          { kind: 'postcode', value: '400002' },
          { kind: 'country', value: 'India' },
        ],
      },
    },
    anniversaries: { d1: { kind: 'birth', date: { '@type': 'PartialDate', month: 5, day: 17 } } },
    notes: { n1: { note: 'Likes tea, not coffee;\nCall after 10' } },
    keywords: { Clients: true },
    media: { m1: { kind: 'photo', blobId: 'blob1', mediaType: 'image/jpeg' } },
  };

  it('writes vCard 4.0 that reads back the same', () => {
    const text = cardToVcard(card, new Map([['blob1', 'data:image/jpeg;base64,AAAA']]));
    expect(text.startsWith('BEGIN:VCARD\r\nVERSION:4.0\r\n')).toBe(true);
    expect(text).toContain('BDAY:--0517');
    expect(text).toContain('NOTE:Likes tea\\, not coffee\\;\\nCall after 10');
    for (const line of text.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(76);
    const back = one(text);
    expect(back.uid).toBe(card.uid);
    expect(cardName(back)).toBe('Priya Nair');
    expect(values(back.emails)[0]).toMatchObject({ address: 'priya@client.example', contexts: { work: true }, pref: 1 });
    expect(values(back.phones)[0]).toMatchObject({ number: '+91 22 5550 0101', features: { mobile: true } });
    expect(primaryOrg(back)).toBe('Client Example Ltd');
    expect(primaryTitle(back)).toBe('Lead designer');
    expect(values(back.addresses)[0]?.components?.find((part) => part.kind === 'locality')?.value).toBe('Mumbai');
    expect(values(back.anniversaries)[0]?.date).toEqual({ '@type': 'PartialDate', month: 5, day: 17 });
    expect(values(back.notes)[0]?.note).toBe('Likes tea, not coffee;\nCall after 10');
    expect(back.keywords).toEqual({ Clients: true });
    expect(photoOf(back)?.uri).toBe('data:image/jpeg;base64,AAAA');
  });

  it('writes groups with their members and leaves out photos it was not given', () => {
    const text = cardsToVcf([card, { '@type': 'Card', version: '1.0', kind: 'group', name: { full: 'Clients' }, members: { [card.uid ?? '']: true } }]);
    expect(text.match(/BEGIN:VCARD/gu)).toHaveLength(2);
    expect(text).toContain('KIND:group');
    expect(text).toContain(`MEMBER:${card.uid ?? ''}`);
    expect(text).not.toContain('PHOTO');
  });
});
