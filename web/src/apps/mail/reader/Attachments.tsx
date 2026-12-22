// A message's attachments as tiles: pictures with a thumbnail, the rest with
// their icon. Open a preview (pictures, PDFs, text, Markdown, .eml), download,
// rename (for this visit: downloads and saves use the new name), save into
// Files or a folder of it, add an invitation to the calendar, import a
// message, or download them all as a zip.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { navigate, pickFolder, t } from '@shell';
import { fileIcon, formatSize } from '@lib/files';
import type { EmailBodyPart } from '../data/types';
import { downloadAll, downloadUrl, saveToFiles, startDownload, type SavedFrom } from './attachments-data';
import { previewKind, PreviewDialog, type PreviewTarget } from './preview';

/** Pictures small enough to show as a thumbnail, and how many tiles get one. */
const THUMB_MAX = 5_000_000;
const THUMBS = 12;
const THUMB_TYPES = /^image\/(?:png|jpe?g|gif|webp|avif|bmp)$/i;

const isCalendar = (type: string, name: string) => /^(?:text\/calendar|application\/ics)$/i.test(type) || /\.ics$/i.test(name);
const isMessage = (type: string, name: string) => /^message\/rfc822$/i.test(type) || /\.eml$/i.test(name);

/** A picture's thumbnail, loaded from the message (no network beyond Aird). */
function Thumb({ account, part }: Readonly<{ account: string; part: EmailBodyPart }>) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    getEngine()
      .download(account, part.blobId ?? '', part.name ?? 'image', part.type ?? 'image/png')
      .then(
        (blob) => {
          if (!live) return;
          made = URL.createObjectURL(blob);
          setUrl(made);
        },
        () => undefined,
      );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [account, part.blobId]);
  if (!url) return <Icon name="image" size={20} />;
  return <img class="mail-attachment-thumb" src={url} alt="" loading="lazy" decoding="async" />;
}

interface TileProps {
  readonly account: string;
  readonly part: EmailBodyPart;
  readonly name: string;
  readonly thumb: boolean;
  readonly onPreview: (target: PreviewTarget) => void;
  readonly onRename: (name: string) => void;
  readonly from?: SavedFrom | null;
}

function savedToast(path: string): void {
  toast({ message: t('mail.attachment.saved', { path }), tone: 'success', action: { label: t('mail.attachment.openFiles'), run: () => navigate(`/files/${path.split('/').slice(0, -1).map(encodeURIComponent).join('/')}`) } });
}

function tileMenu({ account, part, name, onPreview, onRename, from }: TileProps, target: PreviewTarget, canPreview: boolean): MenuEntry[] {
  const type = part.type ?? 'application/octet-stream';
  const href = downloadUrl(account, part.blobId ?? '', name);
  return [
    ...(canPreview ? [{ id: 'preview', label: t('mail.attachment.preview'), icon: 'eye', run: () => onPreview(target) }] : []),
    { id: 'download', label: t('mail.attachment.download'), icon: 'download', run: () => startDownload(href, name) },
    {
      id: 'rename',
      label: t('mail.attachment.renameMenu'),
      icon: 'pencil',
      run: async () => {
        const next = await promptDialog({ title: t('mail.attachment.renameTitle'), label: t('mail.attachment.newName'), value: name, confirmLabel: t('mail.attachment.rename'), validate: (text) => (text.trim() && !/[\\/]/.test(text) ? null : t('mail.attachment.badName')) });
        if (next?.trim()) onRename(next.trim());
      },
    },
    { kind: 'separator' },
    { id: 'files', label: t('mail.attachment.saveToFiles'), icon: 'folder-down', run: async () => savedToast((await saveToFiles(account, part, undefined, name, from)).path) },
    {
      id: 'folder',
      label: t('mail.attachment.saveToFolder'),
      icon: 'folder-input',
      run: async () => {
        const folder = await pickFolder({ title: t('mail.attachment.saveToFolderTitle', { name }), confirmLabel: t('mail.attachment.saveHere') });
        if (folder !== null) savedToast((await saveToFiles(account, part, folder, name, from)).path);
      },
    },
    ...(isCalendar(type, name)
      ? [{ id: 'calendar', label: t('mail.invite.add'), icon: 'calendar-plus', run: async () => (await import('./invite')).addCalendarFile(account, part) }]
      : []),
    ...(isMessage(type, name) ? [{ id: 'import', label: t('mail.eml.import'), icon: 'mail-plus', run: async () => (await import('./eml')).importMessage(account, part.blobId ?? '', name) }] : []),
  ];
}

function Tile(props: Readonly<TileProps>) {
  const { account, part, name, thumb, onPreview } = props;
  const type = part.type ?? 'application/octet-stream';
  const target: PreviewTarget = { account, blobId: part.blobId ?? '', name, type, size: part.size ?? 0 };
  const canPreview = !!previewKind(type, name, part.size ?? 0);
  const href = downloadUrl(account, part.blobId ?? '', name);
  return (
    <li class="mail-attachment" data-thumb={thumb ? '' : undefined}>
      <button
        type="button"
        class="mail-attachment-main"
        title={canPreview ? t('mail.attachment.previewName', { name }) : t('mail.attachment.downloadName', { name })}
        onClick={() => {
          if (canPreview) onPreview(target);
          else startDownload(href, name);
        }}
      >
        {thumb ? <Thumb account={account} part={part} /> : <Icon name={fileIcon(type, name)} size={20} />}
        <span class="mail-attachment-text">
          <span class="mail-attachment-name">{name}</span>
          <span class="mail-attachment-size">{formatSize(part.size ?? 0)}</span>
        </span>
      </button>
      <a class="btn btn-ghost btn-xs btn-square" href={href} download={name} aria-label={t('mail.attachment.downloadName', { name })} title={t('mail.attachment.download')}>
        <Icon name="download" size={14} />
      </a>
      <MenuButton icon="more-vertical" size="xs" label={t('mail.attachment.more', { name })} entries={tileMenu(props, target, canPreview)} />
    </li>
  );
}

export function Attachments({ account, parts, subject, emailId }: Readonly<{ account: string; parts: readonly EmailBodyPart[]; subject: string; emailId?: string }>) {
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [zipping, setZipping] = useState<string | null>(null);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  if (!parts.length) return null;
  const total = parts.reduce((sum, part) => sum + (part.size ?? 0), 0);
  let thumbs = 0;
  return (
    <section class="mail-attachments" aria-label={t('mail.attachment.label', { count: parts.length })}>
      <div class="mail-attachments-head">
        <Icon name="paperclip" size={16} />
        <span>{t('mail.attachment.summary', { count: parts.length, size: formatSize(total) })}</span>
        {parts.length > 1 ? (
          <Button
            size="xs"
            variant="ghost"
            icon="download"
            busy={zipping !== null}
            onClick={async () => {
              setZipping('0');
              try {
                await downloadAll(account, parts, `${(subject || 'attachments').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'attachments'}.zip`, (done, count) => setZipping(`${done}/${count}`), names);
              } finally {
                setZipping(null);
              }
            }}
          >
            {zipping ? t('mail.attachment.zipping', { progress: zipping }) : t('mail.attachment.downloadAll')}
          </Button>
        ) : null}
      </div>
      <ul class="mail-attachment-list">
        {parts.map((part) => {
          const name = names.get(part.blobId ?? '') ?? (part.name || t('mail.attachment.unnamed'));
          const thumb = THUMB_TYPES.test(part.type ?? '') && (part.size ?? 0) <= THUMB_MAX && thumbs < THUMBS;
          if (thumb) thumbs += 1;
          return (
            <Tile
              key={part.blobId ?? name}
              account={account}
              part={part}
              name={name}
              thumb={thumb}
              from={emailId ? { emailId, subject } : null}
              onPreview={setPreview}
              onRename={(next) => {
                setNames(new Map(names).set(part.blobId ?? '', next));
                toast({ message: t('mail.attachment.renamed', { name: next }), tone: 'success' });
              }}
            />
          );
        })}
      </ul>
      <PreviewDialog target={preview} onClose={() => setPreview(null)} />
    </section>
  );
}
