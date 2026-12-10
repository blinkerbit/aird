// The mail-io worker: reads picked mail files and writes exports off the
// page, so a large mbox never stalls scrolling. One request at a time:
//   { id, job: 'read', name, bytes }  → { id, messages } (bytes transferred)
//   { id, job: 'write', format, messages } → { id, blob }
import { readMailFile, writeMbox, writeZip, type ExportMessage } from './mail-io';

type Request =
  | { readonly id: number; readonly job: 'read'; readonly name: string; readonly bytes: ArrayBuffer }
  | { readonly id: number; readonly job: 'write'; readonly format: 'mbox' | 'zip'; readonly messages: readonly ExportMessage[] };

const scope = globalThis as unknown as { onmessage: ((event: MessageEvent<Request>) => void) | null; postMessage: (message: unknown, transfer?: Transferable[]) => void };

scope.onmessage = (event) => {
  const request = event.data;
  const run = async () => {
    if (request.job === 'read') {
      const messages = await readMailFile(request.name, new Uint8Array(request.bytes));
      scope.postMessage({ id: request.id, messages }, messages.map((message) => message.bytes.buffer as ArrayBuffer));
      return;
    }
    const blob = request.format === 'zip' ? writeZip(request.messages) : writeMbox(request.messages);
    scope.postMessage({ id: request.id, blob });
  };
  run().catch((error: unknown) => scope.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) }));
};
