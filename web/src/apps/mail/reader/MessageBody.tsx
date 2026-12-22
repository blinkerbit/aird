// One message's body in the reader: fetched, cleaned, images resolved (inline
// cid: images as blob: URLs within a size cap, remote ones through the proxy
// when allowed), then shown in the sandboxed frame.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Skeleton, ErrorState } from '@kit/states';
import { Icon } from '@kit/icons';
import { confirmDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t, getSetting, navigate, theme, useMe } from '@shell';
import { THEMES } from '@kit/tokens';
import type { MailLinkCheck } from '@contracts/wire.generated';
import { loadBody, type Body, type InlinePart } from '../data/bodies';
import { myAddresses } from '../data/identities';
import { cleanHtml, inlineCid, type Cleaned } from './sanitize';
import { MessageFrame, type FrameLook } from './frame';
import { remoteImagesChoice, signImages, trustSender } from './images';
import { useFrameRefs, type RefMarks } from './refs';
import { deceptiveLink, hostOf } from './links';
import { composeValue } from '../state/compose-route';
import { mailView } from '../state/context';
import { openComposer } from '../state/windows';
import { plural } from '../i18n';

/** Inline images over this size stay out (they download as attachments instead). */
const INLINE_CAP = 5_000_000;
const INLINE_TOTAL_CAP = 20_000_000;
/** Pictures the frame may show from the message itself (no SVG: it is a document, not a picture). */
const INLINE_TYPES = /^image\/(?:png|gif|jpe?g|webp|avif|bmp)$/i;

/** The inline parts worth loading, by index: pictures, each under the cap, all under the total cap. */
export function inlinePlan(parts: readonly InlinePart[]): number[] {
  const out: number[] = [];
  let total = 0;
  parts.forEach((part, index) => {
    if (!INLINE_TYPES.test(part.type) || part.size > INLINE_CAP || total + part.size > INLINE_TOTAL_CAP) return;
    total += part.size;
    out.push(index);
  });
  return out;
}

/** The names the body may use for an inline part: its Content-ID, and its place among the inline parts. */
const refsOf = (part: InlinePart, index: number): string[] => [inlineCid(index), ...(part.cid ? [`cid:${part.cid}`.toLowerCase()] : [])];

/** Download the inline pictures as blob: URLs, keyed by every name the body may use (none once `live` says stop). */
async function inlineImages(account: string, body: Body, made: string[], live: () => boolean): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  for (const index of inlinePlan(body.inline)) {
    const part = body.inline[index];
    if (!part || !live()) continue;
    try {
      const blob = await getEngine().download(account, part.blobId, part.name ?? 'image', part.type);
      if (!live()) continue;
      // The type the message claims, not what the server guessed: only pictures pass.
      const url = URL.createObjectURL(blob.type === part.type ? blob : new Blob([blob], { type: part.type }));
      made.push(url);
      for (const ref of refsOf(part, index)) out.set(ref, url);
    } catch {
      // A missing inline image shows as its alt text (and stays an attachment).
    }
  }
  return out;
}

/**
 * The blob ids of the inline parts the body shows: referenced by the body and
 * loaded (while loading, the ones that will load), so they aren't offered again
 * as attachments.
 */
export function shownInline(parts: readonly InlinePart[], cids: readonly string[], loaded: ReadonlyMap<string, string> | null): ReadonlySet<string> {
  const refs = new Set(cids);
  const planned = new Set(inlinePlan(parts));
  const out = new Set<string>();
  parts.forEach((part, index) => {
    const names = refsOf(part, index);
    if (!names.some((name) => refs.has(name))) return;
    if (loaded ? names.some((name) => loaded.has(name)) : planned.has(index)) out.add(part.blobId);
  });
  return out;
}

function themeIsDark(): boolean {
  return THEMES.find((one) => one.id === theme.value)?.dark ?? false;
}

export function frameLook(): FrameLook {
  return {
    dark: getSetting<boolean>('mail.reader_dark') && themeIsDark(),
    textSize: getSetting<number>('mail.reader_text_size') ?? 100,
    fit: getSetting<string>('mail.reader_width') !== 'natural',
    myFont: getSetting<boolean>('mail.reader_my_font'),
    myColours: getSetting<boolean>('mail.reader_my_colours') === true,
    mono: getSetting<boolean>('mail.mono_plain'),
    still: getSetting<boolean>('mail.reader_still_images') === true,
  };
}

/** Whether the app has a dark theme on (the per-message light/dark toggle only makes sense then). */
export const darkTheme = themeIsDark;

export async function checkAndOpen(url: string, text: string): Promise<void> {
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
  /** Marked as phishing: links don't open, pictures stay held. */
  readonly phishing?: boolean;
  /** Show remote images now (setting, trusted sender, or the person asked). */
  readonly showImages: boolean;
  readonly onShowImages: () => void;
  readonly plain: boolean;
  /** This message's own look (its light/dark toggle, reader view) over the settings. */
  readonly look?: Partial<FrameLook>;
  readonly onDocument?: (doc: Document | null) => void;
  readonly onHover?: (url: string | null) => void;
  /** The blob ids of inline pictures the body shows (null until the body is in). */
  readonly onInlineShown?: (blobIds: ReadonlySet<string> | null) => void;
  /** The body as loaded (for invitations, travel cards). */
  readonly onBody?: (body: Body | null) => void;
}

export function MessageBody(props: Readonly<MessageBodyProps>) {
  const { account, emailId, sender, junk, showImages, plain } = props;
  const phishing = props.phishing === true;
  const [body, setBody] = useState<Body | null>(null);
  const [failed, setFailed] = useState(false);
  const [inline, setInline] = useState<ReadonlyMap<string, string> | null>(null);
  const [proxied, setProxied] = useState<ReadonlyMap<string, string | null> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const frameRefs = useFrameRefs();
  const me = useMe();
  const addresses = myAddresses();
  const addressKey = [...addresses].sort((a, b) => a.localeCompare(b)).join(',');
  // References become chips, and mentions of me stand out (not in junk or phishing: there they stay plain links).
  const marks = useMemo<RefMarks | null>(() => {
    if (junk || phishing) return null;
    const mine = new Set(addresses);
    if (me?.mail.primary) mine.add(me.mail.primary.toLowerCase());
    return { origins: [location.origin], username: me?.user.username ?? '', addresses: mine };
  }, [junk, phishing, addressKey, me?.mail.primary, me?.user.username]);

  useEffect(() => {
    let live = true;
    const made: string[] = [];
    setBody(null);
    setFailed(false);
    setInline(null);
    loadBody(account, emailId).then(
      (loaded) => {
        if (!live) return;
        setBody(loaded);
        if (loaded.inline.length) void inlineImages(account, loaded, made, () => live).then((map) => live && setInline(map));
        else setInline(new Map());
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
      for (const url of made) URL.revokeObjectURL(url);
    };
  }, [account, emailId, attempt]);

  useEffect(() => {
    props.onBody?.(body);
  }, [body]);

  const source = sourceOf(body, plain);
  const resolve = (ref: string) => inline?.get(ref.toLowerCase()) ?? null;
  const first: Cleaned | null = useMemo(() => (body ? cleanHtml(source, { images: { kind: 'block' }, inline: resolve }) : null), [body, source, inline]);
  const shown = body && first ? shownInline(body.inline, first.cids, inline) : null;
  const shownKey = shown ? [...shown].sort((a, b) => a.localeCompare(b)).join(',') : null;

  useEffect(() => {
    props.onInlineShown?.(shown);
  }, [shownKey]);

  useEffect(() => {
    if (!first || !showImages || phishing || !first.remote.length) return undefined;
    let live = true;
    signImages(first.remote).then(
      (map) => live && setProxied(map),
      () => live && setProxied(new Map()),
    );
    return () => {
      live = false;
    };
  }, [body, showImages, phishing]);

  if (failed) return <ErrorState title={t('mail.reader.bodyFailed')} onRetry={() => setAttempt((count) => count + 1)} />;
  if (!body || !first) return <Skeleton lines={5} />;
  const loadRemote = showImages && !phishing && proxied;
  const cleaned = loadRemote ? cleanHtml(source, { images: { kind: 'proxy', map: proxied }, inline: resolve }) : first;
  const settings = frameLook();
  // Fixed width applies to plain text: the plain view, or a message that only has text.
  const mono = (plain || !body.rich) && settings.mono;

  return (
    <div class="mail-body">
      {!loadRemote && !phishing && first.blocked > 0 ? <ImagesHeld count={first.blocked} junk={junk} sender={sender} onShow={props.onShowImages} /> : null}
      {first.deceptive > 0 && !phishing ? (
        <p class="mail-safety-note" role="note">
          <Icon name="link" size={14} /> {plural('mail.safety.deceptiveLinks', first.deceptive)}
        </p>
      ) : null}
      {first.trackers > 0 ? (
        <p class="mail-trackers" title={t('mail.images.trackersHint')}>
          <Icon name="shield-check" size={14} /> {t('mail.images.trackers', { count: first.trackers })}
        </p>
      ) : null}
      {body.truncated ? <p class="mail-truncated">{t('mail.reader.truncated')}</p> : null}
      <div class="mail-frame-wrap" ref={frameRefs.wrapper}>
        <MessageFrame
          html={cleaned.html}
          css={plain ? '' : cleaned.css}
          title={props.title}
          look={{ ...settings, mono, ...props.look }}
          quoteLabel={t('mail.reader.showQuoted')}
          stillLabel={t('mail.reader.stillPicture')}
          refs={marks}
          onHover={props.onHover}
          onRefHover={frameRefs.onRefHover}
          onDocument={props.onDocument}
          onLink={(url, text, anchor, keyboard) => {
            // A reference opens its peek; one that turns out to have none opens as a link would have.
            const asLink = () => {
              if (!openLink(url, text, junk, phishing)) globalThis.open(url, '_blank', 'noopener,noreferrer');
            };
            return frameRefs.onLink(anchor, keyboard, asLink) || openLink(url, text, junk, phishing);
          }}
        />
      </div>
    </div>
  );
}

/** What the frame shows: the HTML, or the plain text when the reader asked for plain text and there is some. */
function sourceOf(body: Body | null, plain: boolean): string {
  if (!body) return '';
  if (plain && body.text) return `<div class="aird-plain">${escapeForPlain(body.text)}</div>`;
  return body.html;
}

/**
 * A click on a link in a message. Mail links open the composer, Aird links open here,
 * and links that look like a trick (or any link in junk, when link checks are on) get
 * a check first; in a message marked as phishing no link opens. Returns true when
 * handled; false lets the browser open it in a new tab.
 */
export function openLink(url: string, text: string, junk: boolean, phishing = false): boolean {
  if (phishing) {
    toast({ message: t('mail.banner.phishingLinks'), tone: 'warning' });
    return true;
  }
  if (url.toLowerCase().startsWith('mailto:')) {
    openComposer(composeValue({ mode: 'mailto', account: null, emailId: null, mailto: url }), mailView.peek()?.route ?? null);
    return true;
  }
  if (url.startsWith(location.origin)) {
    navigate(url);
    return true;
  }
  if (!/^https?:/i.test(url)) return false;
  const check = deceptiveLink(url, text) !== null || (junk && getSetting<boolean>('mail.link_check') === true);
  if (check) void checkAndOpen(url, text);
  return check;
}

interface ImagesHeldProps {
  readonly count: number;
  readonly junk: boolean;
  readonly sender: string | null | undefined;
  readonly onShow: () => void;
}

/** "Pictures from this sender are hidden" with Show, and Always show for this sender (not when pictures are off in settings). */
function ImagesHeld({ count, junk, sender, onShow }: ImagesHeldProps) {
  const blocked = remoteImagesChoice() === 'block';
  let text = t('mail.images.held', { count });
  if (junk) text = t('mail.images.heldJunk');
  else if (blocked) text = t('mail.images.heldBlocked');
  return (
    <div class="mail-banner mail-banner-info" role="status">
      <Icon name="image-off" size={16} />
      <span class="mail-banner-text">{text}</span>
      <Button size="xs" variant="soft" onClick={onShow}>
        {blocked ? t('mail.images.showOnce') : t('mail.images.show')}
      </Button>
      {!junk && !blocked && sender ? (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            trustSender(sender);
            onShow();
          }}
        >
          {t('mail.images.always', { sender })}
        </Button>
      ) : null}
    </div>
  );
}

function escapeForPlain(text: string): string {
  return text
    .replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
    .replace(/\r?\n/g, '<br>');
}
