// Files coming in: dragged onto a part of the page, or chosen with the system
// file chooser. Dropped folders are read all the way down, and every file
// keeps its path inside what was dropped, so a folder can be uploaded as a
// folder.
//
//   const over = useFileDrop(section, (files) => upload(files), { folders: true });
//   <section ref={section}>… <DropHint shown={over.value} label={t('files.dropHere')} /></section>
//   <Button onClick={async () => upload(await chooseFiles({ folder: true }))}>…</Button>
import { useSignal, type Signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { Icon } from '../icons';

/** A file that came in, and where it sits inside what came in. */
export interface IncomingFile {
  readonly file: File;
  /** 'Holiday/day 1/beach.jpg' for a file inside a dropped folder; just its name for a loose file. */
  readonly path: string;
}

/** Operating systems' own files, never wanted in an upload. */
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Whether a drag carries files (not text or a link). */
export function isFileDrag(event: DragEvent): boolean {
  return [...(event.dataTransfer?.types ?? [])].includes('Files');
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function batchOf(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function readEntry(entry: FileSystemEntry, inside: string, out: IncomingFile[]): Promise<void> {
  if (JUNK.has(entry.name)) return;
  const path = inside + entry.name;
  if (entry.isFile) {
    out.push({ file: await fileOf(entry as FileSystemFileEntry), path });
    return;
  }
  if (!entry.isDirectory) return;
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // A folder comes in batches (100 at a time in Chrome) until an empty one.
  for (let batch = await batchOf(reader); batch.length; batch = await batchOf(reader)) {
    for (const child of batch) await readEntry(child, `${path}/`, out);
  }
}

export interface ReadDropOptions {
  /** Read dropped folders (each file keeps its path); otherwise folders are skipped. */
  readonly folders?: boolean;
}

/**
 * Everything a drop carries. Call it inside the drop handler: the browser
 * forgets what was dropped once the handler returns (reading folders goes on
 * after that). Folders that can't be read are skipped.
 */
export function readDrop(data: DataTransfer | null, options: ReadDropOptions = {}): Promise<IncomingFile[]> {
  if (!data) return Promise.resolve([]);
  // Taken now, while the drop is still readable.
  const items = [...data.items].filter((item) => item.kind === 'file').map((item) => ({ entry: item.webkitGetAsEntry?.() ?? null, file: item.getAsFile() }));
  const loose = items.length ? [] : [...data.files];
  return (async () => {
    const out: IncomingFile[] = loose.map((file) => ({ file, path: file.name }));
    for (const { entry, file } of items) {
      if (entry?.isDirectory) {
        if (options.folders) await readEntry(entry, '', out).catch(() => undefined);
      } else if (file && !JUNK.has(file.name)) {
        out.push({ file, path: file.name });
      }
    }
    return out;
  })();
}

export interface FileDropOptions extends ReadDropOptions {
  /** Off while the element should not take drops (default on). */
  readonly enabled?: boolean;
}

/** Watches an element for file drags: true while files are over it; `onFiles` gets what was dropped. */
export function useFileDrop(
  target: { readonly current: HTMLElement | null },
  onFiles: (files: IncomingFile[]) => void,
  options: FileDropOptions = {},
): Signal<boolean> {
  const over = useSignal(false);
  const latest = useRef({ onFiles, options });
  latest.current = { onFiles, options };
  useEffect(() => {
    const el = target.current;
    if (!el) return undefined;
    let depth = 0;
    const wanted = (event: DragEvent) => latest.current.options.enabled !== false && isFileDrag(event);
    const enter = (event: DragEvent): void => {
      if (!wanted(event)) return;
      event.preventDefault();
      depth += 1;
      over.value = true;
    };
    const move = (event: DragEvent): void => {
      if (!wanted(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const leave = (event: DragEvent): void => {
      if (!wanted(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) over.value = false;
    };
    const drop = (event: DragEvent): void => {
      depth = 0;
      over.value = false;
      if (!wanted(event) || event.defaultPrevented) return;
      event.preventDefault();
      void readDrop(event.dataTransfer, latest.current.options).then((files) => {
        if (files.length) latest.current.onFiles(files);
      });
    };
    el.addEventListener('dragenter', enter);
    el.addEventListener('dragover', move);
    el.addEventListener('dragleave', leave);
    el.addEventListener('drop', drop);
    return () => {
      el.removeEventListener('dragenter', enter);
      el.removeEventListener('dragover', move);
      el.removeEventListener('dragleave', leave);
      el.removeEventListener('drop', drop);
    };
  }, [target]);
  return over;
}

export interface ChooseFilesOptions {
  /** Several files (default), or one. */
  readonly multiple?: boolean;
  /** The kinds offered, as the input's accept: 'image/*,.pdf'. */
  readonly accept?: string;
  /** A whole folder instead of files: each file keeps its path inside it. */
  readonly folder?: boolean;
}

/**
 * The system file chooser. Call it straight from a click (browsers open it
 * only then). Resolves with what was chosen, or [] when cancelled.
 */
export function chooseFiles(options: ChooseFilesOptions = {}): Promise<IncomingFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    input.multiple = options.multiple ?? true;
    if (options.accept) input.accept = options.accept;
    if (options.folder) input.webkitdirectory = true;
    let settled = false;
    const finish = (files: IncomingFile[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])].filter((file) => !JUNK.has(file.name));
      finish(files.map((file) => ({ file, path: file.webkitRelativePath || file.name })));
    });
    input.addEventListener('cancel', () => finish([]));
    document.body.append(input);
    input.click();
  });
}

export interface DropHintProps {
  readonly shown: boolean;
  /** Already translated: "Drop files to attach them". */
  readonly label: string;
  readonly icon?: IconName;
}

/** Covers the element (give it position: relative) while files are dragged over it. */
export function DropHint({ shown, label, icon = 'upload' }: Readonly<DropHintProps>) {
  if (!shown) return null;
  return (
    <div class="kit-drop-hint" aria-hidden="true">
      <Icon name={icon} size={24} />
      <span>{label}</span>
    </div>
  );
}
