// One message's body in the reader: fetched, cleaned, images resolved (inline
// cid: images as data: URLs within a size cap, remote ones through the proxy
// when allowed), then shown in the sandboxed frame.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Skeleton, ErrorState } from '@kit/states';
import { Icon } from '@kit/icons';
import { confirmDialog } from '@kit/dialog';
import { t, getSetting, navigate, theme } from '@shell';
import { THEMES } from '@kit/tokens';
import type { MailLinkCheck } from '@contracts/wire.generated';
import { loadBody, type Body } from '../data/bodies';
import { cleanHtml, type Cleaned } from './sanitize';
import { MessageFrame, type FrameLook } from './frame';
import { signImages, trustSender } from './images';
import { composeValue } from '../state/compose-route';
import { go, readRoute } from '../state/route';
import { mailView } from '../state/context';

/** Inline images over this size stay out (they download as attachments instead). */
const INLINE_CAP = 5_000_000;
const INLINE_TOTAL_CAP = 20_000_000;

async function inlineImages(account: string, body: Body): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  let total = 0;
  for (const [index, part] of body.inline.entries()) {
    if (!part.type.startsWith('image/') || part.size > INLINE_CAP || total + part.size > INLINE_TOTAL_CAP) continue;
    total += part.size;
    try {
      const blob = await getEngine().download(account, part.blobId, part.name ?? 'image', part.type);
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error('read failed'));
        reader.readAsDataURL(blob);
      });
      if (!url.startsWith('data:image/')) continue;
      if (part.cid) out.set(`cid:${part.cid}`.toLowerCase(), url);
      out.set(`aird-inline:${index}`, url);
    } catch {
      // A missing inline image shows as its alt text.
    }
  }
  return out;
}

export function frameLook(): FrameLook {
  const dark = getSetting<boolean>('mail.reader_dark') && (THEMES.find((one) => one.id === theme.value)?.dark ?? false);
  return {
    dark,
    textSize: getSetting<number>('mail.reader_text_size') ?? 100,
    fit: getSetting<string>('mail.reader_width') !== 'natural',
    myFont: getSetting<boolean>('mail.reader_my_font'),
    mono: getSetting<boolean>('mail.mono_plain'),
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** The link's text claims a different site than the link goes to. */
export function deceptiveLink(href: string, text: string): string | null {
  const shown = /([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(text.trim())?.[1]?.toLowerCase().replace(/^www\./, '');
  if (!shown || !/^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(text.trim())) return null;
  const real = hostOf(href);
  if (!real || real === shown || real.endsWith(`.${shown}`) || shown.endsWith(`.${real}`)) return null;
  return real;
}

async function checkAndOpen(url: string, text: string): Promise<void> {
  const real = deceptiveLink(url, text);
  let body = real ? t('mail.link.mismatch', { shown: text.trim(), real }) : t('mail.link.checkBody', { url });
  try {
    const check = await getEngine().http.post<MailLinkCheck>('/api/mail/links/check', { url });
    if (check.final && hostOf(check.final) !== hostOf(url)) body = `${body}\n\n${t('mail.link.redirects', { final: check.final, hops: check.hops.length - 1 })}`;
  } catch {
    // The check is advice; opening still works.
  }
  const ok = await confirmDialog({ title: t('mail.link.title'), body, confirmLabel: t('mail.link.open'), danger: !!real });
  if (ok) globalThis.open(url, '_blank', 'noopener,noreferrer');
}

export interface MessageBodyProps {
  readonly account: string;
  readonly emailId: string;
  readonly sender: string | undefined;
  /** Spoken frame title. */
  readonly title: string;
  readonly junk: boolean;
  /** Show remote images now (setting, trusted sender, or the person asked). */
  readonly showImages: boolean;
  readonly onShowImages: () => void;
  readonly plain: boolean;
  readonly onDocument?: (doc: Document | null) => void;
  readonly onHover?: (url: string | null) => void;
}

export function MessageBody(props: Readonly<MessageBodyProps>) {
  const { account, emailId, sender, junk, showImages, plain } = props;
  const [body, setBody] = useState<Body | null>(null);
  const [failed, setFailed] = useState(false);
  const [inline, setInline] = useState<ReadonlyMap<string, string>>(new Map());
  const [proxied, setProxied] = useState<ReadonlyMap<string, string | null> | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setBody(null);
    setFailed(false);
    loadBody(account, emailId).then(
      (loaded) => {
        if (!live) return;
        setBody(loaded);
        if (loaded.inline.length) void inlineImages(account, loaded).then((map) => live && setInline(map));
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [account, emailId, attempt]);

  const source = body ? (plain ? (body.text ? `<div class="aird-plain">${escapeForPlain(body.text)}</div>` : body.html) : body.html) : '';
  const first: Cleaned | null = body ? cleanHtml(source, { images: { kind: 'block' }, inline: (ref) => inline.get(ref.toLowerCase()) ?? null, origin: location.origin }) : null;

  useEffect(() => {
    if (!first || !showImages || !first.remote.length) return;
    let live = true;
    signImages(first.remote).then(
      (map) => live && setProxied(map),
      () => live && setProxied(new Map()),
    );
    return () => {
      live = false;
    };
  }, [body, showImages]);

  if (failed) return <ErrorState title={t('mail.reader.bodyFailed')} onRetry={() => setAttempt((count) => count + 1)} />;
  if (!body || !first) return <Skeleton lines={5} />;
  const cleaned = showImages && proxied ? cleanHtml(source, { images: { kind: 'proxy', map: proxied }, inline: (ref) => inline.get(ref.toLowerCase()) ?? null, origin: location.origin }) : first;

  return (
    <div class="mail-body">
      {!showImages && first.blocked > 0 ? (
        <div class="mail-banner mail-banner-info" role="status">
          <Icon name="image-off" size={16} />
          <span class="mail-banner-text">{junk ? t('mail.images.heldJunk') : t('mail.images.held', { count: first.blocked })}</span>
          <Button size="xs" variant="soft" onClick={props.onShowImages}>
            {t('mail.images.show')}
          </Button>
          {!junk && sender ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                trustSender(sender);
                props.onShowImages();
              }}
            >
              {t('mail.images.always', { sender })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {first.trackers > 0 ? (
        <p class="mail-trackers" title={t('mail.images.trackersHint')}>
          <Icon name="shield-check" size={14} /> {t('mail.images.trackers', { count: first.trackers })}
        </p>
      ) : null}
      {body.truncated ? <p class="mail-truncated">{t('mail.reader.truncated')}</p> : null}
      <MessageFrame
        html={cleaned.html}
        css={plain ? '' : cleaned.css}
        title={props.title}
        look={{ ...frameLook(), mono: plain && frameLook().mono }}
        quoteLabel={t('mail.reader.showQuoted')}
        onHover={props.onHover}
        onDocument={props.onDocument}
        onLink={(url, text) => {
          if (url.toLowerCase().startsWith('mailto:')) {
            const view = mailView.peek();
            go(view?.route ?? readRoute({}), { compose: composeValue({ mode: 'mailto', account: null, emailId: null, mailto: url }) });
            return true;
          }
          if (url.startsWith(location.origin)) {
            navigate(url);
            return true;
          }
          if (!/^https?:/i.test(url)) return false;
          if (deceptiveLink(url, text) || (getSetting<boolean>('mail.link_check') && junk)) {
            void checkAndOpen(url, text);
            return true;
          }
          return false;
        }}
      />
    </div>
  );
}

function escapeForPlain(text: string): string {
  return text
    .replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
    .replace(/\r?\n/g, '<br>');
}
