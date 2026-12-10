// Import and export: mail files in (.eml, .mbox, .zip of .eml) and out (a
// folder, all mail or the whole account as .mbox, .zip or a CSV list), Mail
// settings and templates as a file, and opening a single .eml without
// importing it. Files are read and written in the mail-io worker; the jobs
// themselves are in settings/io-run. Imports pick up where they stopped when
// the same file is chosen again, and keep to the server's upload limit.
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { getSetting, navigate, t, workerUrl } from '@shell';
import type { MailAccount } from '../../data/accounts';
import type { MailboxSet } from '../../data/mailboxes';
import { assembleBody, primeBody } from '../../data/bodies';
import { MessageBody } from '../../reader/MessageBody';
import { mailboxSets } from '../../state/context';
import { ask } from '../../pickers/host';
import { plural } from '../../i18n';
import type { ExportFormat, ExportMessage, MailFileMessage } from '../../workers/mail-io';
import { MAIL_SETTINGS, type MailTagDef } from '../defs';
import { folderChoices } from '../RuleEditor';
import { exportMail, exportName, importMessages, readProgress, remaining, type ExportKind, type ExportScope, type ExportSink, type ExportStream, type Failure, type Progress } from '../io-run';
import { saveSetting, SettingsGroup } from '../rows';

let worker: Worker | null = null;
let nextId = 1;
let nextSession = 1;

/** The worker couldn't start (blocked, or a page from a build without it): the page does the job. */
class NoWorker extends Error {}

/** Ask the mail-io worker for something (see workers/mail-io.worker.ts). */
function workerCall<T>(url: string, message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  worker ??= new Worker(url, { type: 'module', name: 'mail-io' });
  const id = nextId++;
  const running = worker;
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      running.removeEventListener('message', listen);
      running.removeEventListener('error', failed);
    };
    const listen = (event: MessageEvent<{ id: number; error?: string; result?: unknown }>) => {
      if (event.data.id !== id) return;
      stop();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.result as T);
    };
    const failed = (event: Event) => {
      stop();
      event.preventDefault();
      if (worker === running) worker = null;
      running.terminate();
      reject(new NoWorker('mail-io worker failed'));
    };
    running.addEventListener('message', listen);
    running.addEventListener('error', failed);
    running.postMessage({ ...message, id }, transfer);
  });
}

/** A picked file's messages, read in the worker (or on the page without one). */
async function readFile(file: File): Promise<MailFileMessage[]> {
  const url = workerUrl('mail-io');
  if (url) {
    try {
      const bytes = await file.arrayBuffer();
      return await workerCall<MailFileMessage[]>(url, { job: 'read', name: file.name, bytes }, [bytes]);
    } catch (error) {
      if (!(error instanceof NoWorker)) throw error;
    }
  }
  const io = await import('../../workers/mail-io');
  return io.readMailFile(file.name, new Uint8Array(await file.arrayBuffer()));
}

/** An .mbox or .zip written a message at a time, in the worker (or on the page without one). */
async function exportStream(format: ExportFormat): Promise<ExportStream> {
  const url = workerUrl('mail-io');
  if (url) {
    const session = nextSession++;
    try {
      await workerCall<null>(url, { job: 'open', session, format });
      return {
        add: (message: ExportMessage) => workerCall<Blob>(url, { job: 'add', session, message }, [message.bytes.buffer as ArrayBuffer]),
        finish: () => workerCall<Blob>(url, { job: 'finish', session }),
      };
    } catch (error) {
      if (!(error instanceof NoWorker)) throw error;
    }
  }
  const io = await import('../../workers/mail-io');
  const writer = io.writerFor(format);
  const type = io.MIME_TYPES[format];
  return {
    add: (message) => Promise.resolve(new Blob(writer.add(message) as BlobPart[], { type })),
    finish: () => Promise.resolve(new Blob(writer.finish() as BlobPart[], { type })),
  };
}

/** The browser's "save as" (Chromium): the file is written as the export goes. */
type SavePicker = (options: { suggestedName: string; types?: { description: string; accept: Record<string, string[]> }[] }) => Promise<{ createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void>; abort: () => Promise<void> }> }>;

const MIME: Readonly<Record<ExportKind, string>> = { mbox: 'application/mbox', zip: 'application/zip', csv: 'text/csv' };

/**
 * Where an export goes: a file the person picks, written as it goes, where
 * the browser can; else the parts are kept as blobs (which the browser may
 * keep on disk) and downloaded at the end. Null when the person cancels.
 */
async function openSink(name: string, kind: ExportKind): Promise<ExportSink | null> {
  const picker = (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (picker) {
    try {
      const handle = await picker({ suggestedName: name, types: [{ description: name, accept: { [MIME[kind]]: [`.${kind}`] } }] });
      const file = await handle.createWritable();
      return { write: (part) => file.write(part), close: () => file.close(), abort: () => file.abort() };
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return null;
      // Not allowed here (an iframe, a policy): download instead.
    }
  }
  const parts: Blob[] = [];
  return {
    write: (part) => {
      parts.push(part);
      return Promise.resolve();
    },
    close: () => {
      const url = URL.createObjectURL(new Blob(parts, { type: MIME[kind] }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return Promise.resolve();
    },
    abort: () => {
      parts.length = 0;
      return Promise.resolve();
    },
  };
}

function progressLine(progress: Progress): string {
  if (progress.waitingUntil) return t('mail.io.waiting', { time: formatInstant(progress.waitingUntil, { timeStyle: 'short' }) });
  if (progress.total) return t('mail.io.progress', { done: progress.done, total: progress.total, name: progress.label });
  return progress.label;
}

function ProgressRow({ progress, onStop }: Readonly<{ progress: Progress; onStop: () => void }>) {
  return (
    <div class="mail-io-progress" role="status" aria-live="polite">
      <progress max={progress.total || undefined} value={progress.total ? progress.done : undefined} aria-label={progress.label} />
      <span>{progressLine(progress)}</span>
      <Button size="sm" variant="ghost" onClick={onStop}>
        {t('mail.io.stop')}
      </Button>
    </div>
  );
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

/** Open a .eml from the device: the server reads it (Email/parse) without keeping it, and it shows in a dialog. */
export async function openEml(account: string, file: File): Promise<void> {
  const engine = getEngine();
  const uploaded = await engine.upload(account, file);
  const [result] = await engine.jmap([['Email/parse', { accountId: account, blobIds: [uploaded.blobId], properties: ['subject', 'from', 'sentAt', 'htmlBody', 'textBody', 'bodyValues', 'attachments'], fetchAllBodyValues: true }]]);
  const parsed = (result?.parsed as Record<string, { subject?: string | null; htmlBody?: []; textBody?: []; bodyValues?: Record<string, never> }> | undefined)?.[uploaded.blobId];
  if (!parsed) throw new Error('unparsable');
  const id = `file:${uploaded.blobId}`;
  primeBody(account, id, assembleBody(parsed.htmlBody ?? [], parsed.textBody ?? [], parsed.bodyValues ?? {}));
  await ask<null>((done) => <OpenedMessage account={account} id={id} title={parsed.subject || file.name} onDone={done} />);
}

/** What the last import couldn't bring in, shown under the import controls. */
function FailedList({ failed }: Readonly<{ failed: readonly Failure[] }>) {
  if (!failed.length) return null;
  return (
    <div class="mail-settings-warning mail-io-failed" role="note">
      <Icon name="warning" size={16} />
      <div>
        <p>{plural('mail.io.failedHint', failed.length)}</p>
        <ul>
          {failed.slice(0, 10).map((item) => (
            <li key={item.index}>
              <span class="mail-io-failed-name">{item.name}</span>
              <span class="mail-settings-item-sub">{item.reason}</span>
            </li>
          ))}
        </ul>
        {failed.length > 10 ? <p class="mail-settings-item-sub">{plural('mail.io.failedMore', failed.length - 10)}</p> : null}
      </div>
    </div>
  );
}

/** Put a part's main button in view and focus it (the folder menu's Import or Export opens the page there). */
function useFocusPart(focus: boolean | undefined) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focus) return;
    button.current?.scrollIntoView?.({ block: 'center' });
    button.current?.focus({ preventScroll: true });
  }, [focus]);
  return button;
}

interface PartProps {
  readonly account: string;
  readonly set: MailboxSet | undefined;
  /** The folder to start with (from the folder menu). */
  readonly folder?: string;
  readonly focus?: boolean;
}

function ImportGroup({ account, set, folder, focus }: Readonly<PartProps>) {
  const input = useRef<HTMLInputElement>(null);
  const folders = folderChoices(set, '').slice(1);
  const [target, setTarget] = useState(() => (folder && folders.some((item) => item.value === folder) ? folder : (set?.byRole.get('inbox')?.id ?? '')));
  const [keepFlags, setKeepFlags] = useState(true);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [failed, setFailed] = useState<readonly Failure[]>([]);
  const abort = useRef<AbortController | null>(null);
  const choose = useFocusPart(focus);

  const run = async (files: readonly File[]) => {
    const controller = new AbortController();
    abort.current = controller;
    let imported = 0;
    const failures: Failure[] = [];
    setFailed([]);
    try {
      for (const file of files) {
        setProgress({ label: t('mail.io.reading', { name: file.name }), done: 0, total: 0 });
        const messages = await readFile(file);
        const before = readProgress(file);
        if (before.done || before.failed.length) toast({ message: t('mail.io.resuming', { name: file.name, count: remaining(before, messages.length), total: messages.length }), tone: 'info' });
        const result = await importMessages({ account, set, file, messages, target: target || (set?.byRole.get('inbox')?.id ?? ''), keepFlags, signal: controller.signal, onProgress: setProgress });
        imported += result.imported;
        failures.push(...result.failed);
      }
      setFailed(failures);
      if (failures.length) toast({ message: t('mail.io.importedSome', { imported: plural('mail.io.imported', imported), failed: plural('mail.io.failed', failures.length) }), tone: 'warning', timeoutMs: 0 });
      else toast({ message: plural('mail.io.imported', imported), tone: 'success' });
    } catch (error) {
      setFailed(failures);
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
        <ProgressRow progress={progress} onStop={() => abort.current?.abort()} />
      ) : (
        <div class="mail-settings-row-actions">
          <Button ref={choose} variant="primary" size="sm" icon="upload" disabled={!folders.length} onClick={() => input.current?.click()}>
            {t('mail.io.chooseFiles')}
          </Button>
        </div>
      )}
      <p class="mail-settings-hint">{t('mail.io.paceHint')}</p>
      <FailedList failed={failed} />
    </SettingsGroup>
  );
}

const EVERYTHING = '*';

function scopeOf(choice: string): ExportScope {
  if (choice === EVERYTHING) return { kind: 'everything' };
  return choice ? { kind: 'folder', folder: choice } : { kind: 'all' };
}

function ExportGroup({ account, set, folder, focus }: Readonly<PartProps>) {
  const [choice, setChoice] = useState(folder ?? '');
  const exportButton = useFocusPart(focus);
  const [kind, setKind] = useState<ExportKind>('mbox');
  const [progress, setProgress] = useState<Progress | null>(null);
  const abort = useRef<AbortController | null>(null);
  const choices = [{ value: '', label: t('mail.io.allMail') }, { value: EVERYTHING, label: t('mail.io.everything') }, ...folderChoices(set, '').slice(1)];

  const run = async () => {
    const scope = scopeOf(choice);
    const name = exportName(scope, kind, set);
    // First, while the press still counts as one: the browser's "save as".
    const sink = await openSink(name, kind);
    if (!sink) return;
    const controller = new AbortController();
    abort.current = controller;
    setProgress({ label: t('mail.io.exporting'), done: 0, total: 0 });
    try {
      const stream = kind === 'csv' ? null : await exportStream(kind);
      const tags = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
      const count = await exportMail({ account, set, scope, kind, sink, stream, signal: controller.signal, onProgress: setProgress }, tags);
      toast(count ? { message: plural('mail.io.exported', count, { name }), tone: 'success' } : { message: t('mail.io.nothingToExport'), tone: 'info' });
    } catch {
      await sink.abort().catch(() => undefined);
      toast({ message: controller.signal.aborted ? t('mail.io.exportStopped') : t('mail.io.exportFailed'), tone: controller.signal.aborted ? 'info' : 'error' });
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  return (
    <SettingsGroup title={t('mail.io.exportTitle')} hint={t('mail.io.exportHint')}>
      <div class="mail-rule-grid">
        <Select label={t('mail.io.exportWhat')} options={choices} value={choice} onChange={setChoice} />
        <Select<ExportKind>
          label={t('mail.io.format')}
          options={[
            { value: 'mbox', label: t('mail.io.formatMbox') },
            { value: 'zip', label: t('mail.io.formatZip') },
            { value: 'csv', label: t('mail.io.formatCsv'), description: t('mail.io.formatCsvHint') },
          ]}
          value={kind}
          onChange={setKind}
        />
      </div>
      {progress ? (
        <ProgressRow progress={progress} onStop={() => abort.current?.abort()} />
      ) : (
        <div class="mail-settings-row-actions">
          <Button ref={exportButton} variant="primary" size="sm" icon="download" onClick={() => run()}>
            {t('mail.io.export')}
          </Button>
        </div>
      )}
    </SettingsGroup>
  );
}

/** Settings that make sense on another account: not recent lists, this device's layout, or rules this account made. */
const PORTABLE = MAIL_SETTINGS.filter((def) => def.scope === 'account' && !/recent_|send_mode|notifications|mail\.away/.test(def.key)).map((def) => def.key);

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

/** Where a folder menu's Import or Export sent the page (each visit counts anew). */
interface Opened {
  readonly folder: string;
  readonly part: 'import' | 'export' | null;
  readonly at: number;
}

export function ImportExportPage({ accounts, query }: Readonly<{ accounts: readonly MailAccount[]; query: Readonly<Record<string, string>> }>) {
  const [chosen, setChosen] = useState(() => accounts.find((item) => item.isPrimary)?.id ?? accounts[0]?.id ?? '');
  const [opened, setOpened] = useState<Opened | null>(null);
  const writable = accounts.filter((account) => !account.isReadOnly);
  const set = mailboxSets.value.get(chosen);

  // From a folder's menu: /mail/settings/io?account=<id>&folder=<mailboxId>&do=import|export.
  useEffect(() => {
    const { account, folder } = query;
    const part = query.do;
    if (!account && !folder && !part) return;
    navigate('/mail/settings/io', { replace: true });
    if (account && writable.some((item) => item.id === account)) setChosen(account);
    setOpened({ folder: folder ?? '', part: part === 'import' || part === 'export' ? part : null, at: Date.now() });
  }, [query.account, query.folder, query.do]);

  if (!chosen) return null;
  const visit = opened?.at ?? 0;
  return (
    <>
      {writable.length > 1 ? (
        <div class="mail-settings-row">
          <Select label={t('mail.settings.account')} options={writable.map((item) => ({ value: item.id, label: item.name }))} value={chosen} onChange={setChosen} />
        </div>
      ) : null}
      <ImportGroup key={`i-${chosen}-${set?.status}-${visit}`} account={chosen} set={set} folder={opened?.folder} focus={opened?.part === 'import'} />
      <ExportGroup key={`e-${chosen}-${visit}`} account={chosen} set={set} folder={opened?.folder} focus={opened?.part === 'export'} />
      <SettingsFiles account={chosen} />
    </>
  );
}
