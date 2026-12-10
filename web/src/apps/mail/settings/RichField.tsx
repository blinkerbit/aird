// A small rich-text box for signatures, templates and away replies. It uses
// the composer's editor, loaded only when a box is shown.
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { Spinner } from '@kit/states';
import { t } from '@shell';
import type { MessageKey } from '@contracts/ui';
import type { MailEditor, MarkName } from '../compose/editor';

export interface RichFieldProps {
  readonly label: string;
  readonly hint?: string;
  readonly html: string;
  readonly placeholder?: string;
  /** Called with the HTML and the same text without formatting. */
  readonly onChange: (html: string, text: string) => void;
}

const MARKS: readonly { mark: MarkName; icon: string; label: MessageKey }[] = [
  { mark: 'bold', icon: 'bold', label: 'mail.format.bold' },
  { mark: 'italic', icon: 'italic', label: 'mail.format.italic' },
  { mark: 'underline', icon: 'underline', label: 'mail.format.underline' },
];

export function RichField({ label, hint, html, placeholder, onChange }: RichFieldProps) {
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<MailEditor | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    import('../compose/editor')
      .then(({ createEditor }) => {
        if (!alive || !host.current) return;
        const made = createEditor({
          element: host.current,
          html,
          placeholder: placeholder ?? '',
          label,
          dir: 'auto',
          spellcheck: true,
          lang: document.documentElement.lang || 'en',
          onChange: () => changed.current(made.getHTML(), made.getText()),
          onImage: () => Promise.resolve(null),
          onFiles: () => undefined,
          onSubmit: () => undefined,
        });
        editor.current = made;
        stop = made.onState(() => setTick((tick) => tick + 1));
        setReady(true);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
      stop?.();
      editor.current?.destroy();
      editor.current = null;
    };
  }, []);

  const link = async () => {
    const current = editor.current;
    if (!current) return;
    const href = await promptDialog({ title: t('mail.format.link'), label: t('mail.format.linkAddress'), value: current.linkAt() ?? 'https://', confirmLabel: t('mail.format.linkApply') });
    if (href === null) return;
    current.link(href.trim() || null);
    current.focus();
  };

  return (
    <div class="mail-rich-field">
      <span id={`${id}-label`} class="mail-settings-label">
        {label}
      </span>
      {hint ? <p class="mail-settings-hint">{hint}</p> : null}
      <div class="mail-rich-box">
        <div class="mail-format-bar" role="toolbar" aria-labelledby={`${id}-label`}>
          {MARKS.map((item) => (
            <IconButton
              key={item.mark}
              icon={item.icon}
              label={t(item.label)}
              size="xs"
              variant="ghost"
              disabled={!ready}
              aria-pressed={editor.current?.isActive(item.mark) ? 'true' : 'false'}
              onClick={() => {
                editor.current?.toggle(item.mark);
                editor.current?.focus();
              }}
            />
          ))}
          <IconButton icon="list" label={t('mail.format.bullets')} size="xs" variant="ghost" disabled={!ready} onClick={() => editor.current?.list('bullet')} />
          <IconButton icon="link" label={t('mail.format.link')} size="xs" variant="ghost" disabled={!ready} onClick={() => void link()} />
        </div>
        <div ref={host} class="mail-rich-editor mail-editor" aria-busy={ready ? 'false' : 'true'} />
        {!ready && !failed ? (
          <div class="mail-rich-loading">
            <Spinner size="sm" label={t('mail.settings.loadingEditor')} />
          </div>
        ) : null}
        {failed ? <p class="mail-settings-error">{t('mail.settings.editorFailed')}</p> : null}
      </div>
    </div>
  );
}

/** Plain text as simple HTML (paragraphs and line breaks). */
export function textToHtml(text: string): string {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return text
    .split(/\n{2,}/)
    .map((block) => `<p>${escape(block).replaceAll('\n', '<br>')}</p>`)
    .join('');
}
