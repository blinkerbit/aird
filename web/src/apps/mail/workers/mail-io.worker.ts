// The mail-io worker: reads picked mail files and writes exports off the
// page, so a large mbox never stalls scrolling. Requests carry an id, and the
// answer is { id, result } or { id, error }:
//   { job: 'read', name, bytes }            → the messages (their bytes transferred)
//   { job: 'open', session, format }        → null; starts an export file
//   { job: 'add', session, message }        → a Blob of what to append (message bytes transferred in)
//   { job: 'finish', session }              → a Blob of what closes the file; the session ends
import { MIME_TYPES, readMailFile, writerFor, type ExportFormat, type ExportMessage, type MailWriter } from './mail-io';

type Request =
  | { readonly id: number; readonly job: 'read'; readonly name: string; readonly bytes: ArrayBuffer }
  | { readonly id: number; readonly job: 'open'; readonly session: number; readonly format: ExportFormat }
  | { readonly id: number; readonly job: 'add'; readonly session: number; readonly message: ExportMessage }
  | { readonly id: number; readonly job: 'finish'; readonly session: number };

const scope = globalThis as unknown as { onmessage: ((event: MessageEvent<Request>) => void) | null; postMessage: (message: unknown, transfer?: Transferable[]) => void };

/** Export files being written: session → its writer and type. */
const sessions = new Map<number, { readonly writer: MailWriter; readonly type: string }>();

function session(id: number): { readonly writer: MailWriter; readonly type: string } {
  const found = sessions.get(id);
  if (!found) throw new Error('no such export');
  return found;
}

scope.onmessage = (event) => {
  const request = event.data;
  const run = async () => {
    switch (request.job) {
      case 'read': {
        const messages = await readMailFile(request.name, new Uint8Array(request.bytes));
        scope.postMessage({ id: request.id, result: messages }, messages.map((message) => message.bytes.buffer as ArrayBuffer));
        return;
      }
      case 'open':
        sessions.set(request.session, { writer: writerFor(request.format), type: MIME_TYPES[request.format] });
        scope.postMessage({ id: request.id, result: null });
        return;
      case 'add': {
        const { writer, type } = session(request.session);
        scope.postMessage({ id: request.id, result: new Blob(writer.add(request.message) as BlobPart[], { type }) });
        return;
      }
      case 'finish': {
        const { writer, type } = session(request.session);
        sessions.delete(request.session);
        scope.postMessage({ id: request.id, result: new Blob(writer.finish() as BlobPart[], { type }) });
        return;
      }
    }
  };
  run().catch((error: unknown) => scope.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) }));
};
