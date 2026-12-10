// Import and export: mail files in (.eml, .mbox, .zip of .eml) and out (a
// folder or all mail as .mbox or .zip), Mail settings and templates as a
// file, and opening a single .eml without importing it. Files are read and
// written in the mail-io worker. Imports pick up where they stopped when the
// same file is chosen again, and wait out the server's upload limit.
import { useRef, useState } from 'preact/hooks';
import { getEngine, isEngineError } from '@engine';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { readStored, removeStored, writeStored } from '@lib/storage';
import { getSetting, t, workerUrl } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { allIds } from '../../data/folders';
import { mailboxName, mailboxPath, type MailboxSet } from '../../data/mailboxes';
import { assembleBody, primeBody } from '../../data/bodies';
import { MessageBody } from '../../reader/MessageBody';
import { mailboxSets } from '../../state/context';
import { ask } from '../../pickers/host';
import { plural } from '../../i18n';
import type { ExportMessage, MailFileMessage } from '../../workers/mail-io';
import { MAIL_SETTINGS } from '../defs';
import { folderChoices } from '../RuleEditor';
import { saveSetting, SettingsGroup } from '../rows';

const IMPORTED = '$imported';
const IMPORT_BATCH = 25;
const EXPORT_LIMIT = 5000;
const PROGRESS_KEY = 'aird.mail.import.';

let worker: Worker | null = null;
let nextId = 1;

/** Run a job in the mail-io worker, or on the page without one. */
async function ioJob<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  const url = workerUrl('mail-io');
  if (!url) {
    const io = await import('../../workers/mail-io');
    if (message.job === 'read') return (await io.readMailFile(String(message.name), new Uint8Array(message.bytes as ArrayBuffer))) as T;
    return (message.format === 'zip' ? io.writeZip(message.messages as ExportMessage[]) : io.writeMbox(message.messages as ExportMessage[])) as T;
  }
  worker ??= new Worker(url, { type: 'module', name: 'mail-io' });
  const id = nextId++;
  const running = worker;
  return new Promise<T>((resolve, reject) => {
    const listen = (event: MessageEvent<{ id: number; error?: string; messages?: unknown; blob?: unknown }>) => {
      if (event.data.id !== id) return;
      running.removeEventListener('message', listen);
      if (event.data.error) reject(new Error(event.data.error));
      else resolve((event.data.messages ?? event.data.blob) as T);
    };
    running.addEventListener('message', listen);
    running.postMessage({ ...message, id }, transfer);
  });
}

const fileKey = (file: File) => `${PROGRESS_KEY}${file.name}:${file.size}:${file.lastModified}`;

/** How far an earlier import of this file got (0: from the start). Private windows can't remember: it starts over. */
function readProgress(file: File): number {
  return readStored<number>(fileKey(file)) ?? 0;
}

function writeProgress(file: File, done: number | null): void {
  if (done === null) removeStored(fileKey(file));
  else writeStored(fileKey(file), done);
}

function progressLine(progress: Progress): string {
  if (progress.waitingUntil) return t('mail.io.waiting', { time: formatInstant(progress.waitingUntil, { timeStyle: 'short' }) });
  if (progress.total) return t('mail.io.progress', { done: progress.done, total: progress.total, name: progress.label });
  return progress.label;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    });
  });

interface Progress {
  readonly label: string;
  readonly done: number;
  readonly total: number;
  readonly waitingUntil?: number;
}

/** Folder for a .zip path ("Work/Projects"), made when missing; the chosen folder otherwise. */
async function folderFor(account: string, set: MailboxSet | undefined, path: string | undefined, fallback: string, made: Map<string, string>): Promise<string> {
  if (!path || !set) return fallback;
  const clean = path.replace(/^[^/]*\.zip:\s*/i, '');
  const existing = set.list.find((box) => mailboxPath(box, set.byId).toLowerCase() === clean.toLowerCase());
  if (existing) return existing.id;
  const known = made.get(clean.toLowerCase());
  if (known) return known;
  let parent: string | null = fallback === set.byRole.get('inbox')?.id ? null : fallback;
  for (const part of clean.split('/').filter(Boolean)) {
    const under = set.list.find((box) => box.parentId === parent && (box.name ?? '').toLowerCase() === part.toLowerCase());
    if (under) {
      parent = under.id;
      continue;
    }
    const [result] = await getEngine().jmap([['Mailbox/set', { accountId: account, create: { box: { name: part, parentId: parent } } }]]);
    const id = (result?.created as Record<string, { id: string }> | undefined)?.box?.id;
    if (!id) return fallback;
    parent = id;
  }
  if (parent) made.set(clean.toLowerCase(), parent);
  return parent ?? fallback;
}

/** Upload one message, waiting out the server's hourly upload limit when it's reached. */
async function uploadMessage(account: string, bytes: MailFileMessage['bytes'], signal: AbortSignal, onWait: (until: number) => void): Promise<string> {
  for (;;) {
    try {
      return (await getEngine().upload(account, new Blob([bytes as BlobPart], { type: 'message/rfc822' }), { signal })).blobId;
    } catch (error) {
      if (!isEngineError(error) || error.code !== 'rate_limited') throw error;
      const wait = Math.max(30_000, (error.retryAfter ?? 60) * 1000);
      onWait(Date.now() + wait);
      await sleep(wait, signal);
    }
  }
}

interface ImportRun {
  readonly account: string;
  readonly set: MailboxSet | undefined;
  readonly file: File;
  readonly target: string;
  readonly keepFlags: boolean;
  readonly signal: AbortSignal;
  readonly total: number;
  /** Folders made for this file so far, by lower-case path. */
  readonly made: Map<string, string>;
  readonly onProgress: (progress: Progress) => void;
}

/** Upload one batch and import it; `before` is how many messages came ahead of it. */
async function importBatch(run: ImportRun, batch: readonly MailFileMessage[], before: number): Promise<void> {
  const emails: Record<string, Record<string, unknown>> = {};
  for (const [index, message] of batch.entries()) {
    run.signal.throwIfAborted();
    const blobId = await uploadMessage(run.account, message.bytes, run.signal, (until) => run.onProgress({ label: run.file.name, done: before + index, total: run.total, waitingUntil: until }));
    const keywords = Object.fromEntries([IMPORTED, ...(run.keepFlags ? message.keywords : ['$seen'])].map((keyword) => [keyword, true]));
    const box = await folderFor(run.account, run.set, message.folder, run.target, run.made);
    emails[String(index)] = { blobId, mailboxIds: { [box]: true }, keywords };
    run.onProgress({ label: run.file.name, done: before + index + 1, total: run.total });
  }
  const [result] = await getEngine().jmap([['Email/import', { accountId: run.account, emails }]]);
  const failed = Object.keys((result?.notCreated as Record<string, unknown> | undefined) ?? {}).length;
  if (failed === batch.length) throw new Error('refused');
}

/** Import a file's messages in batches. It remembers how far it got, so a stopped import carries on from there. */
async function importMessages(account: string, set: MailboxSet | undefined, file: File, messages: readonly MailFileMessage[], target: string, keepFlags: boolean, signal: AbortSignal, onProgress: (progress: Progress) => void): Promise<number> {
  const run: ImportRun = { account, set, file, target, keepFlags, signal, onProgress, total: messages.length, made: new Map() };
  for (let done = readProgress(file); done < run.total; done += IMPORT_BATCH) {
    await importBatch(run, messages.slice(done, done + IMPORT_BATCH), done);
    writeProgress(file, Math.min(done + IMPORT_BATCH, run.total));
  }
  writeProgress(file, null);
  return run.total;
}

function OpenedMessage({ account, id, title, onDone }: Readonly<{ account: string; id: string; title: string; onDone: (value: null) => void }>) {
  const [open, setOpen] = useState(true);
  const [images, setImages] = useState(false);
  return (
    <Dialog
      open={open}
      size="lg"
      title={title}
      onClose={() => {
        setOpen(false);
        onDone(null);
      }}
    >
      <div class="mail-opened-file">
        <MessageBody account={account} emailId={id} sender={undefined} title={title} junk={false} showImages={images} onShowImages={() => setImages(true)} plain={false} />
      </div>
    </Dialog>
  );
}

async function openEml(account: string, file: File): Promise<void> {
  const engine = getEngine();
  const uploaded = await engine.upload(account, file);
  const [result] = await engine.jmap([['Email/parse', { accountId: account, blobIds: [uploaded.blobId], properties: ['subject', 'from', 'sentAt', 'htmlBody', 'textBody', 'bodyValues', 'attachments'], fetchAllBodyValues: true }]]);
  const parsed = (result?.parsed as Record<string, { subject?: string | null; htmlBody?: []; textBody?: []; bodyValues?: Record<string, never> }> | undefined)?.[uploaded.blobId];
  if (!parsed) throw new Error('unparsable');
  const id = `file:${uploaded.blobId}`;
  primeBody(account, id, assembleBody(parsed.htmlBody ?? [], parsed.textBody ?? [], parsed.bodyValues ?? {}));
  await ask<null>((done) => <OpenedMessage account={account} id={id} title={parsed.subject || file.name} onDone={done} />);
}

function ImportGroup({ account, set }: Readonly<{ account: string; set: MailboxSet | undefined }>) {
  const input = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState(() => set?.byRole.get('inbox')?.id ?? '');
  const [keepFlags, setKeepFlags] = useState(true);
  const [progress, setProgress] = useState<Progress | null>(null);
  const abort = useRef<AbortController | null>(null);
  const folders = folderChoices(set, '').slice(1);

  const run = async (files: readonly File[]) => {
    const controller = new AbortController();
    abort.current = controller;
    let imported = 0;
    try {
      for (const file of files) {
        setProgress({ label: t('mail.io.reading', { name: file.name }), done: 0, total: 0 });
        const bytes = await file.arrayBuffer();
        const messages = await ioJob<MailFileMessage[]>({ job: 'read', name: file.name, bytes }, [bytes]);
        const resumed = readProgress(file);
        if (resumed) toast({ message: t('mail.io.resuming', { name: file.name, done: resumed, total: messages.length }), tone: 'info' });
        imported += (await importMessages(account, set, file, messages, target || (set?.byRole.get('inbox')?.id ?? ''), keepFlags, controller.signal, setProgress)) - resumed;
      }
      toast({ message: plural('mail.io.imported', imported), tone: 'success' });
    } catch (error) {
      if (controller.signal.aborted) toast({ message: t('mail.io.importStopped'), tone: 'info' });
      else toast({ message: t('mail.io.importFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  return (
    <SettingsGroup title={t('mail.io.importTitle')} hint={t('mail.io.importHint')}>
      <div class="mail-rule-grid">
        <Select label={t('mail.io.importInto')} options={folders} value={target} onChange={setTarget} />
        <Check label={t('mail.io.keepFlags')} description={t('mail.io.keepFlagsHint')} checked={keepFlags} onChange={setKeepFlags} />
      </div>
      <input
        ref={input}
        type="file"
        multiple
        accept=".eml,.mbox,.mbx,.zip,message/rfc822,application/mbox,application/zip"
        class="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = '';
          if (files.length) void run(files);
        }}
      />
      {progress ? (
        <div class="mail-io-progress" role="status" aria-live="polite">
          <progress max={progress.total || undefined} value={progress.total ? progress.done : undefined} aria-label={progress.label} />
          <span>{progressLine(progress)}</span>
          <Button size="sm" variant="ghost" onClick={() => abort.current?.abort()}>
            {t('mail.io.stop')}
          </Button>
        </div>
      ) : (
        <div class="mail-settings-row-actions">
          <Button variant="primary" size="sm" icon="upload" disabled={!folders.length} onClick={() => input.current?.click()}>
            {t('mail.io.chooseFiles')}
          </Button>
        </div>
      )}
    </SettingsGroup>
  );
}

function ExportGroup({ account, set }: Readonly<{ account: string; set: MailboxSet | undefined }>) {
  const [folder, setFolder] = useState('');
  const [format, setFormat] = useState<'mbox' | 'zip'>('mbox');
  const [progress, setProgress] = useState<Progress | null>(null);
  const abort = useRef<AbortController | null>(null);
  const folders = [{ value: '', label: t('mail.io.allMail') }, ...folderChoices(set, '').slice(1)];

  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    const engine = getEngine();
    try {
      const skip = ['trash', 'junk'].map((role) => set?.byRole.get(role)?.id).filter((id): id is string => !!id);
      const ids = (await allIds(account, folder ? { inMailbox: folder } : { inMailboxOtherThan: skip })).slice(0, EXPORT_LIMIT);
      if (!ids.length) {
        toast({ message: t('mail.io.nothingToExport'), tone: 'info' });
        return;
      }
      const messages: ExportMessage[] = [];
      for (let at = 0; at < ids.length; at += 200) {
        const [result] = await engine.jmap([['Email/get', { accountId: account, ids: ids.slice(at, at + 200), properties: ['blobId', 'receivedAt', 'from', 'subject', 'mailboxIds'] }]]);
        const list = (result?.list as readonly { id: string; blobId: string; receivedAt?: string; from?: readonly { email: string }[] | null; subject?: string | null; mailboxIds?: Record<string, boolean> }[] | undefined) ?? [];
        for (const email of list) {
          controller.signal.throwIfAborted();
          const blob = await engine.download(account, email.blobId, 'message.eml', 'message/rfc822', { signal: controller.signal });
          const box = set?.byId.get(Object.keys(email.mailboxIds ?? {})[0] ?? '');
          const dir = box && set ? `${mailboxPath(box, set.byId)}/` : '';
          const subject = (email.subject ?? '').replace(/[^\w .-]+/g, ' ').trim().slice(0, 60) || email.id;
          messages.push({ name: `${dir}${subject}.eml`, bytes: new Uint8Array(await blob.arrayBuffer()), from: email.from?.[0]?.email ?? '', date: Date.parse(email.receivedAt ?? '') || Date.now() });
          setProgress({ label: t('mail.io.exporting'), done: messages.length, total: ids.length });
        }
      }
      const file = await ioJob<Blob>({ job: 'write', format, messages }, messages.map((message) => message.bytes.buffer as ArrayBuffer));
      const name = `${folder ? mailboxName(set?.byId.get(folder)) || 'mail' : 'all-mail'}.${format}`;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast({ message: plural('mail.io.exported', messages.length, { name }), tone: 'success' });
    } catch {
      toast({ message: controller.signal.aborted ? t('mail.io.exportStopped') : t('mail.io.exportFailed'), tone: controller.signal.aborted ? 'info' : 'error' });
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  return (
    <SettingsGroup title={t('mail.io.exportTitle')} hint={t('mail.io.exportHint', { limit: EXPORT_LIMIT })}>
      <div class="mail-rule-grid">
        <Select label={t('mail.io.exportWhat')} options={folders} value={folder} onChange={setFolder} />
        <Select<'mbox' | 'zip'>
          label={t('mail.io.format')}
          options={[
            { value: 'mbox', label: t('mail.io.formatMbox') },
            { value: 'zip', label: t('mail.io.formatZip') },
          ]}
          value={format}
          onChange={setFormat}
        />
      </div>
      {progress ? (
        <div class="mail-io-progress" role="status" aria-live="polite">
          <progress max={progress.total} value={progress.done} aria-label={progress.label} />
          <span>{t('mail.io.progress', { done: progress.done, total: progress.total, name: progress.label })}</span>
          <Button size="sm" variant="ghost" onClick={() => abort.current?.abort()}>
            {t('mail.io.stop')}
          </Button>
        </div>
      ) : (
        <div class="mail-settings-row-actions">
          <Button variant="primary" size="sm" icon="download" onClick={() => void run()}>
            {t('mail.io.export')}
          </Button>
        </div>
      )}
    </SettingsGroup>
  );
}

/** Settings that make sense on another account: not recent lists or this device's layout. */
const PORTABLE = MAIL_SETTINGS.filter((def) => def.scope === 'account' && !/recent_|send_mode|notifications/.test(def.key)).map((def) => def.key);

function SettingsFiles({ account }: Readonly<{ account: string }>) {
  const input = useRef<HTMLInputElement>(null);
  const eml = useRef<HTMLInputElement>(null);
  const exportSettings = () => {
    const values = Object.fromEntries(PORTABLE.map((key) => [key, getSetting<unknown>(key)]));
    const url = URL.createObjectURL(new Blob([JSON.stringify({ kind: 'aird.mail.settings', version: 1, values }, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mail-settings.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const importSettings = async (file: File) => {
    try {
      const data = JSON.parse(await file.text()) as { kind?: string; values?: Record<string, unknown> };
      if (data.kind !== 'aird.mail.settings' || !data.values) throw new Error('format');
      const keys = Object.keys(data.values).filter((key) => PORTABLE.includes(key));
      for (const key of keys) await saveSetting(key, data.values[key]);
      toast({ message: plural('mail.io.settingsImported', keys.length), tone: 'success' });
    } catch {
      toast({ message: t('mail.io.settingsImportFailed', { name: file.name }), tone: 'error' });
    }
  };
  return (
    <SettingsGroup title={t('mail.io.filesTitle')} hint={t('mail.io.filesHint')}>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        class="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void importSettings(file);
        }}
      />
      <input
        ref={eml}
        type="file"
        accept=".eml,message/rfc822"
        class="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) openEml(account, file).catch(() => toast({ message: t('mail.io.openFailed', { name: file.name }), tone: 'error' }));
        }}
      />
      <div class="mail-settings-row-actions mail-settings-row-actions-start">
        <Button size="sm" variant="secondary" icon="download" onClick={exportSettings}>
          {t('mail.io.exportSettings')}
        </Button>
        <Button size="sm" variant="secondary" icon="upload" onClick={() => input.current?.click()}>
          {t('mail.io.importSettings')}
        </Button>
        <Button size="sm" variant="secondary" icon="mail-open" onClick={() => eml.current?.click()}>
          {t('mail.io.openEml')}
        </Button>
      </div>
    </SettingsGroup>
  );
}

export function ImportExportPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const [chosen, setChosen] = useState(() => accounts.find((item) => item.isPrimary)?.id ?? accounts[0]?.id ?? '');
  const writable = accounts.filter((account) => !account.isReadOnly);
  const set = mailboxSets.value.get(chosen);
  if (!chosen) return null;
  return (
    <>
      {writable.length > 1 ? (
        <div class="mail-settings-row">
          <Select label={t('mail.settings.account')} options={writable.map((item) => ({ value: item.id, label: item.name }))} value={chosen} onChange={setChosen} />
        </div>
      ) : null}
      <ImportGroup key={`i-${chosen}-${set?.status}`} account={chosen} set={set} />
      <ExportGroup key={`e-${chosen}`} account={chosen} set={set} />
      <SettingsFiles account={chosen} />
    </>
  );
}
