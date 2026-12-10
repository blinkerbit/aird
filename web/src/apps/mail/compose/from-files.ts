// Attach files from Aird's Files (picked with the shell's pickFiles): the
// server copies each file into the mail account as a blob. Files too big to
// attach (or over the large-file size) go back to the composer to be sent as
// share links instead; a file that fails to attach says so and the rest go on.
import { getEngine } from '@engine';
import { toast } from '@kit/toast';
import type { MailFileAttached } from '@contracts/wire.generated';
import { t, type PickedFile } from '@shell';

/** A file from Files, as attaching needs it. */
export type FromFiles = Pick<PickedFile, 'path' | 'name' | 'size'>;

/** Which picked files are attached and which go as links, keeping the attachments within the room left. */
export function splitPicked<File extends FromFiles>(files: readonly File[], room: number, linkFrom: number): { attach: File[]; link: File[] } {
  const attach: File[] = [];
  const link: File[] = [];
  let left = room;
  for (const file of files) {
    if (file.size >= linkFrom || file.size > left) link.push(file);
    else {
      attach.push(file);
      left -= file.size;
    }
  }
  return { attach, link };
}

/** Copy files from Files into the mail account; a file that fails is named in a toast and the rest go on. */
export async function attachFromFiles(account: string, files: readonly FromFiles[]): Promise<MailFileAttached[]> {
  const parts: MailFileAttached[] = [];
  const failures: string[] = [];
  for (const file of files) {
    try {
      parts.push(await getEngine().http.post<MailFileAttached>('/api/mail/files/attach', { accountId: account, path: file.path }));
    } catch {
      failures.push(file.name);
    }
  }
  if (failures.length) toast({ message: t('mail.files.attachFailed', { list: failures.join(', ') }), tone: 'error' });
  return parts;
}
