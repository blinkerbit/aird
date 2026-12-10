// /edit/<path>: edit a text file in the page. Ctrl/Cmd+S saves. It keeps
// what the old editor damaged: a file's line endings (CRLF stays CRLF) and its
// byte order mark; a file that isn't UTF-8 opens read-only instead of being
// rewritten with replacement characters; and a file changed by someone else
// since it was opened is not overwritten without asking.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { formatSize, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { navigate } from '@shell';
import { EDIT_MAX_BYTES, failureOf, readBytes, saveText } from './data/api';
import { entryAt, loadFolder } from './data/folders';
import { explain } from './data/ops';
import { allowed, fileUrl, writableAt } from './data/refs';
import { cleanPath } from './data/types';
import { registerFilesIcons } from './icons';

/** What the editor needs to write a file back the way it was. */
export interface TextShape {
  readonly text: string;
  readonly crlf: boolean;
  readonly bom: boolean;
}

/** Bytes as editable text, or null when they aren't UTF-8 (saving would damage them). */
export function toEditable(bytes: ArrayBuffer): TextShape | null {
  const view = new Uint8Array(bytes);
  const bom = view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf;
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(view);
  } catch {
    return null;
  }
  const crlf = (raw.match(/\r\n/g)?.length ?? 0) > 0 && (raw.match(/\r\n/g)?.length ?? 0) >= (raw.match(/(?<!\r)\n/g)?.length ?? 0);
  return { text: raw.replace(/\r\n/g, '\n'), crlf, bom };
}

/** The text to save, with the file's own line endings and byte order mark. */
export function fromEditable(text: string, shape: Pick<TextShape, 'crlf' | 'bom'>): string {
  const body = shape.crlf ? text.replace(/\r?\n/g, '\r\n') : text;
  return shape.bom ? `﻿${body}` : body;
}

type Load = { readonly state: 'loading' } | { readonly state: 'failed'; readonly error: string } | { readonly state: 'binary' } | { readonly state: 'ready'; readonly shape: TextShape };

function Gutter({ count, top }: Readonly<{ count: number; top: number }>) {
  return (
    <div class="files-edit-gutter" aria-hidden="true">
      <div style={{ transform: `translateY(${-top}px)` }}>{Array.from({ length: count }, (_, index) => `${index + 1}\n`).join('')}</div>
    </div>
  );
}

export default function EditScreen({ params }: Readonly<RouteProps>) {
  registerFilesIcons();
  const path = cleanPath(params['path']);
  const name = path.split('/').pop() ?? path;
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [text, setText] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [scroll, setScroll] = useState(0);
  const [round, setRound] = useState(0);
  const tabLeaves = useRef(false);
  const openedAt = useRef(0);
  const dirty = load.state === 'ready' && text !== saved;
  const mayEdit = allowed('file_edit') && writableAt(path);

  useEffect(() => {
    const abort = new AbortController();
    setLoad({ state: 'loading' });
    // The folder says how big the file is; the top folder says whether it sits in a read-only mount.
    Promise.all([loadFolder(parentPath(path)), loadFolder('')])
      .catch(() => undefined)
      .then(() => {
        const entry = entryAt(path);
        openedAt.current = entry?.modified ?? 0;
        if (entry && entry.size > EDIT_MAX_BYTES) throw new Error(t('files.edit.tooBig', { size: formatSize(entry.size), limit: formatSize(EDIT_MAX_BYTES) }));
        return readBytes(path, { signal: abort.signal });
      })
      .then((bytes) => {
        const shape = toEditable(bytes);
        if (!shape) {
          setLoad({ state: 'binary' });
          return;
        }
        setText(shape.text);
        setSaved(shape.text);
        setLoad({ state: 'ready', shape });
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        const message = error instanceof Error && !('code' in error) ? error.message : explain(failureOf(error));
        setLoad({ state: 'failed', error: message });
      });
    return () => abort.abort();
  }, [path, round]);

  // Leaving the page with changes asks first.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = async () => {
    if (load.state !== 'ready' || busy || !dirty) return;
    setBusy(true);
    try {
      // Someone else's change since this was opened isn't overwritten without asking.
      await loadFolder(parentPath(path), true).catch(() => undefined);
      const now = entryAt(path)?.modified ?? 0;
      if (openedAt.current && now && now !== openedAt.current) {
        const overwrite = await confirmDialog({ title: t('files.edit.changedTitle'), body: t('files.edit.changedBody', { name }), confirmLabel: t('files.edit.overwrite'), danger: true });
        if (!overwrite) return;
      }
      const content = text;
      await saveText(path, fromEditable(content, load.shape));
      setSaved(content);
      await loadFolder(parentPath(path), true).catch(() => undefined);
      openedAt.current = entryAt(path)?.modified ?? 0;
      toast({ message: t('files.edit.saved', { name }), tone: 'success' });
    } catch (error) {
      toast({ message: t('files.edit.saveFailed', { reason: explain(failureOf(error)) }), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (dirty && !(await confirmDialog({ title: t('files.edit.discardTitle'), body: t('files.edit.discardBody', { name }), confirmLabel: t('files.edit.discard'), danger: true }))) return;
    setSaved(text);
    navigate(fileUrl(path));
  };

  let body;
  if (load.state === 'loading') body = <Spinner label={t('files.text.loading')} />;
  else if (load.state === 'failed') body = <ErrorState title={t('files.edit.failed')} body={load.error} onRetry={() => setRound(round + 1)} />;
  else if (load.state === 'binary') body = <EmptyState icon="file" title={t('files.edit.notText')} body={t('files.edit.notTextBody')} />;
  else
    body = (
      <div class="files-edit-area">
        <Gutter count={text.split('\n').length} top={scroll} />
        <textarea
          class="files-edit-text"
          aria-label={t('files.edit.label', { name })}
          spellcheck={false}
          wrap="off"
          readOnly={!mayEdit}
          value={text}
          onInput={(event) => setText(event.currentTarget.value)}
          onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              void save();
              return;
            }
            if (event.key === 'Escape') {
              // Escape, then Tab, leaves the editor (Tab alone indents).
              tabLeaves.current = true;
              return;
            }
            if (event.key === 'Tab' && !event.shiftKey && !tabLeaves.current && mayEdit) {
              event.preventDefault();
              const el = event.currentTarget;
              const start = el.selectionStart;
              const next = `${el.value.slice(0, start)}\t${el.value.slice(el.selectionEnd)}`;
              setText(next);
              requestAnimationFrame(() => el.setSelectionRange(start + 1, start + 1));
              return;
            }
            tabLeaves.current = false;
          }}
        />
      </div>
    );

  let status = '';
  if (load.state === 'ready') status = dirty ? t('files.edit.unsaved') : t('files.edit.allSaved');
  return (
    <div class="files-screen files-edit">
      <header class="files-viewer-head">
        <IconButton icon="arrow-left" label={t('files.edit.back')} onClick={() => void leave()} />
        <div class="files-viewer-title">
          <h1 class="files-name" title={path}>
            {t('files.edit.title', { name })}
          </h1>
          <span class={`files-viewer-meta${dirty ? ' files-edit-dirty' : ''}`} role="status">
            {mayEdit ? status : t('files.edit.readOnly')}
          </span>
        </div>
        {mayEdit ? (
          <Button size="sm" variant="primary" icon="save" busy={busy} disabled={!dirty} onClick={() => save()}>
            {t('files.edit.save')}
          </Button>
        ) : null}
      </header>
      <div class="files-viewer-body">{body}</div>
    </div>
  );
}
