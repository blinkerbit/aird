import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readZip, type ExportMessage } from './mail-io';

// The worker's side of the protocol, driven as the page drives it: each request
// carries an id, and the answer is { id, result } or { id, error }.
type Scope = { onmessage: ((event: MessageEvent) => void) | null; postMessage: (message: unknown, transfer?: Transferable[]) => void };
const scope = globalThis as unknown as Scope;
const posted: { message: { id: number; result?: unknown; error?: string }; transfer: Transferable[] | undefined }[] = [];
const original = { onmessage: scope.onmessage, postMessage: scope.postMessage };
let handler: ((event: MessageEvent) => void) | null = null;

beforeAll(async () => {
  scope.postMessage = (message, transfer) => posted.push({ message: message as { id: number }, transfer });
  await import('./mail-io.worker');
  handler = scope.onmessage ?? handler;
});

afterAll(() => {
  scope.onmessage = original.onmessage;
  scope.postMessage = original.postMessage;
});

async function send(data: Record<string, unknown>): Promise<(typeof posted)[number]> {
  const before = posted.length;
  if (!handler) throw new Error('the worker set no onmessage');
  handler({ data } as MessageEvent);
  await vi.waitFor(() => expect(posted).toHaveLength(before + 1));
  return posted[before] as (typeof posted)[number];
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe('mail-io worker', () => {
  it('reads a picked file and hands the messages back without copying them', async () => {
    const file = bytes('From a@example.com Mon Jan  1 00:00:00 2024\nSubject: one\n\nbody\n');
    const { message, transfer } = await send({ id: 1, job: 'read', name: 'box.mbox', bytes: file.buffer });
    const result = message.result as { name: string; bytes: Uint8Array }[];
    expect(message.id).toBe(1);
    expect(result.map((item) => item.name)).toEqual(['box.mbox #1']);
    expect(transfer).toEqual([result[0]?.bytes.buffer]);
  });

  it('writes an export a message at a time, then closes it', async () => {
    const one: ExportMessage = { name: 'Inbox/a.eml', bytes: bytes('Subject: a\r\n\r\nA'), from: 'a@example.com', date: 0 };
    const two: ExportMessage = { name: 'Inbox/b.eml', bytes: bytes('Subject: b\r\n\r\nB'), from: 'b@example.com', date: 0 };
    expect((await send({ id: 2, job: 'open', session: 7, format: 'zip' })).message).toEqual({ id: 2, result: null });
    const parts = [(await send({ id: 3, job: 'add', session: 7, message: one })).message.result, (await send({ id: 4, job: 'add', session: 7, message: two })).message.result];
    const end = (await send({ id: 5, job: 'finish', session: 7 })).message.result as Blob;
    expect(end.type).toBe('application/zip');
    const zip = new Uint8Array(await new Blob([...(parts as Blob[]), end]).arrayBuffer());
    expect((await readZip(zip, 'out.zip')).map((item) => item.name)).toEqual(['out.zip: Inbox/a.eml', 'out.zip: Inbox/b.eml']);
  });

  it('answers with an error for an export it is not writing', async () => {
    expect((await send({ id: 6, job: 'add', session: 99, message: { name: 'x', bytes: bytes('x'), from: '', date: 0 } })).message).toEqual({ id: 6, error: 'no such export' });
  });
});
