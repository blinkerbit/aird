import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailboxSet } from '../data/mailboxes';
import type { Mailbox } from '../data/types';
import { mboxWriter, readZip, splitMbox, zipWriter, type MailFileMessage, type MailWriter } from '../workers/mail-io';
import {
  csvHeader,
  exportMail,
  folderPath,
  importFailures,
  importMessages,
  parseProgress,
  readProgress,
  remaining,
  waitBeforeUpload,
  type ExportRun,
  type ExportSink,
  type ExportStream,
  type PaceLimits,
} from './io-run';

// The engine as far as import and export use it: uploads, Email/import (the
// test fake server has no Email/import), paged Email/query + Email/get, and
// message downloads.
const fake = vi.hoisted(() => ({
  refuse: new Map<string, { type: string; description?: string }>(),
  imports: [] as string[][],
  emails: [] as Record<string, unknown>[],
  queries: [] as Record<string, unknown>[],
  uploads: 0,
}));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    upload: () => {
      fake.uploads += 1;
      return Promise.resolve({ blobId: `b${fake.uploads}` });
    },
    download: (_account: string, blobId: string) => Promise.resolve(new Blob([`Subject: ${blobId}\r\n\r\nbody of ${blobId}\r\n`])),
    jmap: (calls: readonly [string, Record<string, unknown>][]) => {
      const [method, args] = calls[0] ?? ['', {}];
      if (method === 'Email/import') {
        const emails = args.emails as Record<string, unknown>;
        fake.imports.push(Object.keys(emails));
        const notCreated = Object.fromEntries(Object.keys(emails).flatMap((id) => (fake.refuse.has(id) ? [[id, fake.refuse.get(id)]] : [])));
        const created = Object.fromEntries(Object.keys(emails).flatMap((id) => (fake.refuse.has(id) ? [] : [[id, { id: `e-${id}` }]])));
        return Promise.resolve([{ created, notCreated }]);
      }
      if (method === 'Email/query') {
        fake.queries.push(args);
        const position = args.position as number;
        const limit = args.limit as number;
        const page = fake.emails.slice(position, position + limit);
        return Promise.resolve([{ ids: page.map((email) => email.id), ...(args.calculateTotal ? { total: fake.emails.length } : {}) }, { list: page }]);
      }
      return Promise.resolve([{}]);
    },
  }),
}));

const bytes = (text: string) => new TextEncoder().encode(text);
const message = (index: number): MailFileMessage => ({ name: `m${index}.eml`, bytes: bytes(`Subject: ${index}\r\n\r\nhello`), keywords: ['$seen'] });
const file = (name: string) => new File(['x'], name, { lastModified: 1 });
const signal = () => new AbortController().signal;

const box = (id: string, name: string, extra: Partial<Mailbox> = {}): Mailbox => ({ id, name, parentId: null, ...extra });
function setOf(boxes: readonly Mailbox[]): MailboxSet {
  return {
    account: 'a1',
    list: boxes,
    byId: new Map(boxes.map((item) => [item.id, item])),
    byRole: new Map(boxes.flatMap((item) => (item.role ? [[item.role, item]] : []))),
    tree: [],
    status: 'ready',
    stale: false,
    refresh: () => undefined,
  };
}
const SET = setOf([box('inbox', 'Inbox', { role: 'inbox' }), box('trash', 'Trash', { role: 'trash' }), box('junk', 'Junk', { role: 'junk' }), box('work', 'Work'), box('alpha', 'Alpha', { parentId: 'work' })]);

beforeEach(() => {
  localStorage.clear();
  fake.refuse.clear();
  fake.imports.length = 0;
  fake.emails = [];
  fake.queries.length = 0;
  fake.uploads = 0;
});

afterEach(() => localStorage.clear());

describe('upload pacing', () => {
  const limits: PaceLimits = { files: 3, bytes: 100, windowMs: 1000 };

  it('goes at once while the window has room', () => {
    expect(waitBeforeUpload([], 10, 5000, limits)).toBe(0);
    expect(
      waitBeforeUpload(
        [
          [4500, 10],
          [4600, 10],
        ],
        10,
        5000,
        limits,
      ),
    ).toBe(0);
  });

  it('waits until the oldest uploads leave the window, by count or by size', () => {
    const log = [
      [4200, 10],
      [4500, 10],
      [4900, 10],
    ] as const;
    // Three files already: the oldest leaves the window at 5200.
    expect(waitBeforeUpload(log, 10, 5000, limits)).toBe(200);
    // 90 bytes would pass 100 until the first two have left (5500).
    expect(waitBeforeUpload([[4200, 40], [4500, 40]], 90, 5000, limits)).toBe(500);
    // Uploads older than the window don't count.
    expect(waitBeforeUpload([[3000, 100], [3500, 100]], 50, 5000, limits)).toBe(0);
  });

  it('sends a file bigger than the whole limit at once (the server decides)', () => {
    expect(waitBeforeUpload([[4900, 10]], 500, 5000, limits)).toBe(0);
  });
});

describe('import progress', () => {
  it('reads what older builds stored (a count) and what this one stores', () => {
    expect(parseProgress(12)).toEqual({ done: 12, failed: [] });
    expect(parseProgress({ done: 5, failed: [1, 'x', -2, 3] })).toEqual({ done: 5, failed: [1, 3] });
    expect(parseProgress(null)).toEqual({ done: 0, failed: [] });
    expect(parseProgress('nonsense')).toEqual({ done: 0, failed: [] });
  });

  it('counts what is left: the failed ones and the rest', () => {
    expect(remaining({ done: 4, failed: [1, 2] }, 10)).toBe(8);
    expect(remaining({ done: 10, failed: [12] }, 10)).toBe(0);
  });

  it('lists each refused message with the reason, and counts one the server already has as imported', () => {
    const names = new Map([
      ['m0', { index: 0, name: 'a.eml' }],
      ['m1', { index: 1, name: 'b.eml' }],
      ['m2', { index: 2, name: 'c.eml' }],
    ]);
    const result = { created: { m0: { id: 'e0' } }, notCreated: { m1: { type: 'alreadyExists' }, m2: { type: 'invalidEmail', description: 'No headers' } } };
    expect(importFailures(result, names)).toEqual([{ index: 2, name: 'c.eml', reason: 'No headers' }]);
  });
});

describe('importMessages', () => {
  const run = (name: string, messages: readonly MailFileMessage[]) => ({ account: 'a1', set: SET, file: file(name), messages, target: 'inbox', keepFlags: true, signal: signal(), onProgress: () => undefined });

  it('counts each message on its own, keeps the refused ones, and retries only those next time', async () => {
    fake.refuse.set('m1', { type: 'invalidEmail', description: 'Broken message' });
    const messages = [message(0), message(1), message(2)];
    const first = await importMessages(run('a.mbox', messages));
    expect(first).toEqual({ imported: 2, failed: [{ index: 1, name: 'm1.eml', reason: 'Broken message' }] });
    expect(readProgress(file('a.mbox'))).toEqual({ done: 3, failed: [1] });

    fake.refuse.clear();
    fake.imports.length = 0;
    const second = await importMessages(run('a.mbox', messages));
    expect(fake.imports).toEqual([['m1']]);
    expect(second).toEqual({ imported: 1, failed: [] });
    // Done: nothing left to carry on with.
    expect(readProgress(file('a.mbox'))).toEqual({ done: 0, failed: [] });
  });

  it('stops and says why when not one message of a new import goes in', async () => {
    fake.refuse.set('m0', { type: 'invalidEmail', description: 'Not a message' });
    fake.refuse.set('m1', { type: 'invalidEmail', description: 'Not a message' });
    await expect(importMessages(run('b.mbox', [message(0), message(1)]))).rejects.toThrow('Not a message');
    expect(readProgress(file('b.mbox'))).toEqual({ done: 0, failed: [] });
  });

  it('carries on after the last batch it finished', async () => {
    const messages = Array.from({ length: 30 }, (_, index) => message(index));
    localStorage.clear();
    // An earlier run (an older build) got through the first 25.
    localStorage.setItem(`aird.next.aird.mail.import.c.mbox:${file('c.mbox').size}:1`, JSON.stringify(25));
    const result = await importMessages(run('c.mbox', messages));
    expect(fake.imports).toEqual([['m25', 'm26', 'm27', 'm28', 'm29']]);
    expect(result).toEqual({ imported: 5, failed: [] });
  });
});

describe('export', () => {
  const emails = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `e${index}`,
      blobId: `blob${index}`,
      receivedAt: `2026-01-0${index + 1}T10:00:00Z`,
      from: [{ name: index === 1 ? '=HYPERLINK("x")' : `Person ${index}`, email: `p${index}@example.com` }],
      to: [{ name: null, email: 'me@example.com' }],
      subject: index === 2 ? 'Re: "quotes", commas' : `Subject ${index}`,
      mailboxIds: index === 3 ? { alpha: true } : { inbox: true },
      keywords: index % 2 ? { $seen: true } : {},
      size: 100 + index,
      hasAttachment: index === 0,
    }));

  function sinkInto(parts: Blob[]): ExportSink & { closed: boolean } {
    return {
      closed: false,
      write(part) {
        parts.push(part);
        return Promise.resolve();
      },
      close() {
        this.closed = true;
        return Promise.resolve();
      },
      abort: () => Promise.resolve(),
    };
  }

  const streamOf = (writer: MailWriter): ExportStream => ({
    add: (item) => Promise.resolve(new Blob(writer.add(item) as BlobPart[])),
    finish: () => Promise.resolve(new Blob(writer.finish() as BlobPart[])),
  });

  const exportRun = (parts: Blob[], extra: Partial<ExportRun>): ExportRun & { sink: ReturnType<typeof sinkInto> } => ({
    account: 'a1',
    set: SET,
    scope: { kind: 'all' },
    kind: 'mbox',
    sink: sinkInto(parts),
    stream: null,
    signal: signal(),
    onProgress: () => undefined,
    page: 2,
    ...extra,
  }) as ExportRun & { sink: ReturnType<typeof sinkInto> };

  it('pages through all the mail, oldest first, writing each message as it comes', async () => {
    fake.emails = emails(5);
    const parts: Blob[] = [];
    const progress: number[] = [];
    const run = exportRun(parts, { stream: streamOf(mboxWriter()), onProgress: (step) => progress.push(step.done) });
    expect(await exportMail(run)).toBe(5);
    expect(fake.queries.map((query) => query.position)).toEqual([0, 2, 4]);
    expect(fake.queries[0]).toMatchObject({ filter: { inMailboxOtherThan: ['trash', 'junk'] }, sort: [{ property: 'receivedAt', isAscending: true }], calculateTotal: true });
    expect(progress).toEqual([1, 2, 3, 4, 5]);
    expect(run.sink.closed).toBe(true);
    // One part per message (and the empty end of an mbox).
    expect(parts).toHaveLength(6);
    const mbox = splitMbox(new Uint8Array(await new Blob(parts).arrayBuffer()), 'all.mbox');
    expect(mbox.map((item) => new TextDecoder().decode(item.bytes).split('\n')[0])).toEqual(['Subject: blob0', 'Subject: blob1', 'Subject: blob2', 'Subject: blob3', 'Subject: blob4']);
  });

  it('writes a .zip with each message under its folder path, ready to import again', async () => {
    fake.emails = emails(4);
    const parts: Blob[] = [];
    await exportMail(exportRun(parts, { kind: 'zip', scope: { kind: 'everything' }, stream: streamOf(zipWriter()) }));
    expect(fake.queries[0]?.filter).toBeNull();
    const read = await readZip(new Uint8Array(await new Blob(parts).arrayBuffer()), 'x.zip');
    expect(read.map((item) => item.folder)).toEqual(['Inbox', 'Inbox', 'Inbox', 'Work/Alpha']);
    expect(folderPath(box('alpha', 'Alpha', { parentId: 'work' }), SET.byId)).toBe('Work/Alpha');
  });

  it('writes a spreadsheet: a header, then one quoted, formula-safe line per message', async () => {
    fake.emails = emails(3);
    const parts: Blob[] = [];
    expect(await exportMail(exportRun(parts, { kind: 'csv', scope: { kind: 'folder', folder: 'inbox' } }))).toBe(3);
    expect(fake.queries[0]?.filter).toEqual({ inMailbox: 'inbox' });
    const lines = (await new Blob(parts).text()).replace(/^﻿/, '').split('\r\n');
    expect(lines[0]).toBe(csvHeader().trimEnd());
    expect(lines[0]).toBe('Date,From name,From address,To,Cc,Subject,Folders,Size (bytes),Read,Starred,Tags,Has attachments');
    expect(lines[1]).toBe('2026-01-01T10:00:00Z,Person 0,p0@example.com,me@example.com,,Subject 0,Inbox,100,no,no,,yes');
    expect(lines[2]).toBe(`2026-01-02T10:00:00Z,"'=HYPERLINK(""x"")",p1@example.com,me@example.com,,Subject 1,Inbox,101,yes,no,,no`);
    expect(lines[3]).toBe('2026-01-03T10:00:00Z,Person 2,p2@example.com,me@example.com,,"Re: ""quotes"", commas",Inbox,102,no,no,,no');
  });

  it('stops when asked, without closing the file', async () => {
    fake.emails = emails(5);
    const parts: Blob[] = [];
    const controller = new AbortController();
    const run = exportRun(parts, { kind: 'csv', signal: controller.signal, onProgress: (step) => step.done === 2 && controller.abort() });
    await expect(exportMail(run)).rejects.toThrow();
    expect(run.sink.closed).toBe(false);
  });
});
