import { describe, expect, it } from 'vitest';
import { unzipSync, zipSync } from 'fflate';
import { crc32, csvLine, keywordsOf, mboxWriter, readMailFile, readZip, splitMbox, writeMbox, writerFor, writeZip, zipWriter, type ExportMessage, type MailWriter } from './mail-io';

const latin1 = new TextDecoder('latin1');
const bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const text = (data: Uint8Array) => latin1.decode(data);
const blobBytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe('keywordsOf', () => {
  it('reads Status and X-Status letters', () => {
    expect(keywordsOf(bytes('Status: RO\nX-Status: AFT\nSubject: x\n\nbody'))).toEqual(['$seen', '$flagged', '$answered', '$draft']);
    expect(keywordsOf(bytes('status:\n R\r\n\r\n'))).toEqual(['$seen']);
    expect(keywordsOf(bytes('Subject: x\n\nStatus: R'))).toEqual([]);
  });

  it('reads X-Mozilla-Status bits', () => {
    expect(keywordsOf(bytes('X-Mozilla-Status: 1005\n\n'))).toEqual(['$seen', '$flagged', '$forwarded']);
    expect(keywordsOf(bytes('X-Mozilla-Status: 0002\n\n'))).toEqual(['$answered']);
    expect(keywordsOf(bytes('X-Mozilla-Status: zz01\n\n'))).toEqual([]);
    expect(keywordsOf(bytes('X-Mozilla-Status: 10005\n\n'))).toEqual([]);
  });

  it('reads Gmail labels', () => {
    expect(keywordsOf(bytes('X-Gmail-Labels: Inbox,Starred,Unread\n\n'))).toEqual(['$flagged']);
    expect(keywordsOf(bytes('X-Gmail-Labels: Inbox\n\n'))).toEqual(['$seen']);
  });

  it('lists each keyword once, in the order found', () => {
    expect(keywordsOf(bytes('Status: R\nX-Mozilla-Status: 0003\nX-Gmail-Labels: Starred\n\n'))).toEqual(['$seen', '$answered', '$flagged']);
  });
});

describe('mbox', () => {
  const mbox = [
    'From a@b.example Mon Jan  1 00:00:00 2024',
    'Status: R',
    'Subject: one \xe9',
    '',
    '>From the start',
    '>>From nested',
    '',
    'From c@d.example Tue Jan  2 00:00:00 2024',
    'Subject: two',
    '',
    'hi',
    '',
  ].join('\n');

  it('splits messages and undoes mboxrd quoting', () => {
    const messages = splitMbox(bytes(mbox), 'inbox.mbox');
    expect(messages.map((message) => [message.name, text(message.bytes), message.keywords])).toEqual([
      ['inbox.mbox #1', 'Status: R\nSubject: one \xe9\n\nFrom the start\n>From nested\n', ['$seen']],
      ['inbox.mbox #2', 'Subject: two\n\nhi', []],
    ]);
  });

  it('takes a file without From lines as one message', () => {
    const data = bytes('Subject: x\n\nbody');
    expect(splitMbox(data, 'x.mbox')).toEqual([{ name: 'x.mbox', bytes: data, keywords: [] }]);
  });

  it('writes mboxrd, and reads it back', async () => {
    const messages: ExportMessage[] = [
      { name: 'one', bytes: bytes('Subject: a\r\n\r\nFrom here\r\n>From there'), from: 'ana@example.com', date: Date.UTC(2024, 0, 2, 3, 4, 5) },
      { name: 'two', bytes: bytes('Subject: b\n\nend\n'), from: ' ', date: Date.UTC(2025, 11, 31, 23, 59, 59) },
    ];
    const blob = writeMbox(messages);
    expect(blob.type).toBe('application/mbox');
    const data = await blobBytes(blob);
    expect(text(data)).toBe(
      [
        'From ana@example.com Tue Jan  2 03:04:05 2024',
        'Subject: a',
        '',
        '>From here',
        '>>From there',
        '',
        'From MAILER-DAEMON Wed Dec 31 23:59:59 2025',
        'Subject: b',
        '',
        'end',
        '',
        '',
      ].join('\n'),
    );
    expect(splitMbox(data, 'out.mbox').map((message) => text(message.bytes))).toEqual(['Subject: a\n\nFrom here\n>From there\n', 'Subject: b\n\nend\n']);
  });
});

describe('zip', () => {
  it('computes CRC-32', () => {
    expect(crc32(bytes('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('writes .eml files with unique names, and reads them back with their folders', async () => {
    const message = (name: string, body: string): ExportMessage => ({ name, bytes: bytes(body), from: 'a@b', date: 0 });
    const blob = writeZip([message('Work/a.eml', 'Status: R\n\none'), message('Work/a.eml', 'two'), message('Work/a.eml', 'three'), message('b:c?.eml', 'four'), message('b:c?.eml', 'five')]);
    expect(blob.type).toBe('application/zip');
    const read = await readZip(await blobBytes(blob), 'export.zip');
    expect(read.map((item) => [item.name, text(item.bytes), item.keywords, item.folder])).toEqual([
      ['export.zip: Work/a.eml', 'Status: R\n\none', ['$seen'], 'Work'],
      ['export.zip: Work/a (2).eml', 'two', [], 'Work'],
      ['export.zip: Work/a (3).eml', 'three', [], 'Work'],
      ['export.zip: b_c_.eml', 'four', [], undefined],
      // A second copy is numbered from the safe name.
      ['export.zip: b_c_ (2).eml', 'five', [], undefined],
    ]);
    expect('folder' in (read[3] ?? {})).toBe(false);
  });

  it('reads deflated entries and skips what is not mail', async () => {
    const archive = zipSync({
      'Inbox/m1.eml': [bytes(`X-Gmail-Labels: Inbox\n\n${'hello '.repeat(20)}`), { level: 6 }],
      'Inbox/M2.EML': [bytes('stored'), { level: 0 }],
      'notes.txt': [bytes('not mail'), { level: 0 }],
      '__MACOSX/Inbox/._m1.eml': [bytes('resource fork'), { level: 0 }],
    });
    const read = await readZip(archive, 'mail.zip');
    expect(read.map((item) => [item.name, text(item.bytes), item.keywords, item.folder])).toEqual([
      ['mail.zip: Inbox/m1.eml', `X-Gmail-Labels: Inbox\n\n${'hello '.repeat(20)}`, ['$seen'], 'Inbox'],
      ['mail.zip: Inbox/M2.EML', 'stored', [], 'Inbox'],
    ]);
  });

  it('refuses a file that is not a zip', async () => {
    await expect(readZip(bytes('just text, long enough to look for the end record'), 'x.zip')).rejects.toThrow('not a zip');
    await expect(readZip(bytes('PK'), 'x.zip')).rejects.toThrow('not a zip');
  });
});

describe('readMailFile', () => {
  it('reads by name or by content', async () => {
    const zip = await blobBytes(writeZip([{ name: 'a.eml', bytes: bytes('zipped'), from: '', date: 0 }]));
    expect((await readMailFile('archive.ZIP', zip)).map((item) => item.name)).toEqual(['archive.ZIP: a.eml']);
    expect((await readMailFile('archive', zip)).map((item) => item.name)).toEqual(['archive: a.eml']);
    const mbox = bytes('From x Mon Jan  1 00:00:00 2024\nSubject: a\n\nbody\n');
    expect((await readMailFile('box.mbx', mbox)).map((item) => item.name)).toEqual(['box.mbx #1']);
    expect((await readMailFile('box.mbox', bytes('Subject: a\n\nno from line'))).map((item) => item.name)).toEqual(['box.mbox']);
    expect((await readMailFile('noname', mbox)).map((item) => item.name)).toEqual(['noname #1']);
    const eml = bytes('Status: RO\n\nbody');
    expect(await readMailFile('one.eml', eml)).toEqual([{ name: 'one.eml', bytes: eml, keywords: ['$seen'] }]);
  });
});

describe('writing a message at a time', () => {
  const messages: ExportMessage[] = [
    { name: 'Inbox/one.eml', bytes: bytes('Subject: one\r\n\r\nFrom me'), from: 'a@example.com', date: Date.UTC(2024, 0, 2) },
    { name: 'Work/two.eml', bytes: bytes('Subject: two\r\n\r\nbody'), from: 'b@example.com', date: Date.UTC(2024, 0, 3) },
    { name: 'Work/two.eml', bytes: bytes('Subject: three\r\n\r\nbody'), from: '', date: Date.UTC(2024, 0, 4) },
  ];
  const piecewise = async (writer: MailWriter) => blobBytes(new Blob([...messages.flatMap((message) => writer.add(message)), ...writer.finish()] as BlobPart[]));

  it('makes the same file as writing it all at once', async () => {
    expect(await piecewise(mboxWriter())).toEqual(await blobBytes(writeMbox(messages)));
    expect(await piecewise(zipWriter())).toEqual(await blobBytes(writeZip(messages)));
    expect(await piecewise(writerFor('zip'))).toEqual(await blobBytes(writeZip(messages)));
  });

  it('keeps nothing of an mbox, and only the directory of a zip, between messages', () => {
    const zip = zipWriter();
    const [local, body] = zip.add(messages[0] as ExportMessage);
    expect(body).toBe(messages[0]?.bytes);
    expect(local?.length).toBe(30 + 'Inbox/one.eml'.length);
    expect(mboxWriter().finish()).toEqual([]);
  });

  it('switches to ZIP64 records past the limits, and reads the result back', async () => {
    const many = Array.from({ length: 5 }, (_, index): ExportMessage => ({ name: `Box/m${index}.eml`, bytes: bytes(`Subject: ${index}\r\n\r\nbody ${index}`), from: '', date: 0 }));
    // As if the archive held more than 65,535 messages and passed 4 GB: after 3 entries and 100 bytes.
    const data = await blobBytes(writeZip(many, { entries: 3, offset: 100 }));
    const view = new DataView(data.buffer);
    const end = data.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(0xffff);
    expect(view.getUint32(end + 16, true)).toBe(0xffffffff);
    expect(view.getUint32(end - 20, true)).toBe(0x07064b50);
    const read = await readZip(data, 'big.zip');
    expect(read.map((item) => [item.name, text(item.bytes), item.folder])).toEqual(many.map((item) => [`big.zip: ${item.name}`, text(item.bytes), 'Box']));
    // Another reader agrees.
    const other = unzipSync(data);
    expect(Object.keys(other)).toEqual(many.map((item) => item.name));
    expect(text(other['Box/m4.eml'] ?? new Uint8Array())).toBe('Subject: 4\r\n\r\nbody 4');
  });
});

describe('csvLine', () => {
  it('quotes commas, quotes and line breaks, and ends with CRLF', () => {
    expect(csvLine(['plain', 'a,b', 'say "hi"', 'two\nlines', 42, true])).toBe('plain,"a,b","say ""hi""","two\nlines",42,true\r\n');
  });

  it('puts a quote mark before text a spreadsheet would run as a formula', () => {
    expect(csvLine(['=SUM(A1:A9)', '+1', '-2', '@cmd', '\tx', 'safe = text', -3])).toBe("'=SUM(A1:A9),'+1,'-2,'@cmd,'\tx,safe = text,-3\r\n");
  });
});
