// Writing mail: new, reply, reply all, forward, redirect, edit as new, a draft
// continued or a mailto: link. Recipients as chips with suggestions, the
// sending identity (send as or on behalf of a shared mailbox), the rich
// editor (TipTap, loaded only here) or plain text, attachments with progress
// (from the device or from Files), signatures, templates, autosaved drafts,
// checks before sending, undo send, send later and follow-up reminders.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Dialog, confirmDialog, promptDialog } from '@kit/dialog';
import { DateField, TimeField } from '@kit/datetime';
import { TextArea, TextField } from '@kit/field';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { useBreakpoint } from '@kit/layout';
import type { MailFileAttached } from '@contracts/wire.generated';
import { getSetting, setSetting, t, useMe } from '@shell';
import { addDays, formatInstant, localTimeZone, toInstant, todayIn, type PlainDate, type PlainTime } from '@lib/time';
import type { MailAccount } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import { DETAIL_PROPS } from '../data/props';
import { loadBody, escapeHtml, htmlToText } from '../data/bodies';
import { loadRecords } from '../data/load';
import { applyUpdates } from '../data/mutate';
import { useIdentities, myAddresses } from '../data/identities';
import { KEYWORD, whereOf, type Email, type Identity } from '../data/types';
import type { Template } from '../settings/defs';
import { readCompose, type ComposeTarget } from '../state/compose-route';
import { go, type MailRoute } from '../state/route';
import { announceReply, repliersOf } from '../state/presence';
import { fullTime } from '../list/MailRow';
import { formatSize, fileIcon } from '../reader/attachments-data';
import type { MailEditor } from './editor';
import { FilesPicker } from './FilesPicker';
import { Recipients } from './Recipients';
import {
  attribution,
  externalRecipients,
  forwardHeaderHtml,
  forwardSubject,
  mentionsAttachment,
  parseMailto,
  pickIdentity,
  quoteHtml,
  quoteText,
  replyAddresses,
  replySubject,
  replyThreading,
  type Draft,
  type Part,
  type Recipient,
} from './model';
import { DraftSaver, followUp, sendDraft } from './send';

interface Upload {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly blobId: string | null;
  readonly progress: number;
  readonly error: string | null;
  readonly cid?: string;
  readonly abort?: () => void;
}

interface Initial {
  readonly account: string;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  readonly subject: string;
  /** The editable part. */
  readonly html: string;
  /** Quoted original or forwarded message, kept below the editor. */
  readonly quote: { readonly html: string; readonly text: string } | null;
  readonly attachments: readonly Upload[];
  readonly inReplyTo: readonly string[];
  readonly references: readonly string[];
  readonly original: Email | null;
  readonly draftId: string | null;
  readonly identityId: string | null;
}

const AUTOSAVE_MS = 2500;
const RECENT_MAX = 200;

function addresses(list: Email['to']): Recipient[] {
  return (list ?? []).map((address) => (address.name ? { name: address.name, email: address.email } : { email: address.email }));
}

async function loadOriginal(account: string, id: string): Promise<Email | null> {
  const records = await loadRecords<Email>(whereOf(account, 'Email'), [id], DETAIL_PROPS);
  return records.get(id) ?? null;
}

async function prepare(target: ComposeTarget, fallbackAccount: string, me: ReadonlySet<string>): Promise<Initial> {
  const empty: Initial = { account: fallbackAccount, to: [], cc: [], bcc: [], subject: '', html: '', quote: null, attachments: [], inReplyTo: [], references: [], original: null, draftId: null, identityId: null };
  if (target.mode === 'new') return empty;
  if (target.mode === 'mailto') {
    const fields = parseMailto(target.mailto ?? '');
    return { ...empty, to: fields.to, cc: fields.cc, bcc: fields.bcc, subject: fields.subject, html: fields.body ? escapeHtml(fields.body).replace(/\r?\n/g, '<br>') : '', inReplyTo: fields.inReplyTo ? [fields.inReplyTo] : [] };
  }
  const account = target.account ?? fallbackAccount;
  const original = target.emailId ? await loadOriginal(account, target.emailId) : null;
  if (!original) return { ...empty, account };
  const body = await loadBody(account, original.id).catch(() => null);
  const when = original.sentAt ?? original.receivedAt;
  const whenText = when ? fullTime(Date.parse(when)) : '';
  const files: Upload[] = (original.attachments ?? [])
    .filter((part) => part.blobId)
    .map((part) => ({ key: part.blobId ?? '', name: part.name ?? 'attachment', type: part.type ?? 'application/octet-stream', size: part.size ?? 0, blobId: part.blobId ?? null, progress: 1, error: null, ...(part.cid && part.disposition === 'inline' ? { cid: part.cid.replace(/^<|>$/g, '') } : {}) }));
  switch (target.mode) {
    case 'draft':
      return { ...empty, account, to: addresses(original.to), cc: addresses(original.cc), bcc: addresses(original.bcc), subject: original.subject ?? '', html: body?.html ?? '', attachments: files, inReplyTo: original.inReplyTo ?? [], references: original.references ?? [], draftId: original.id, original };
    case 'editAsNew':
      return { ...empty, account, to: addresses(original.to), cc: addresses(original.cc), bcc: addresses(original.bcc), subject: original.subject ?? '', html: body?.html ?? '', attachments: files };
    case 'redirect':
    case 'forward': {
      const header = forwardHeaderHtml(original, whenText, {
        title: t('mail.compose.forwarded'),
        from: t('mail.details.from'),
        date: t('mail.details.date'),
        subject: t('mail.details.subject'),
        to: t('mail.details.to'),
        cc: t('mail.details.cc'),
      });
      const html = `${header}${body?.html ?? ''}`;
      return { ...empty, account, subject: forwardSubject(original.subject), quote: { html, text: `${htmlToText(header)}\n${body?.text ?? ''}` }, attachments: files, original };
    }
    default: {
      const all = target.mode === 'replyAll';
      const who = replyAddresses(original, me, all);
      const intro = attribution(original, whenText);
      const threading = replyThreading(original);
      return {
        ...empty,
        account,
        to: who.to,
        cc: who.cc,
        subject: replySubject(original.subject),
        quote: { html: quoteHtml(original, body?.html ?? escapeHtml(original.preview ?? ''), intro), text: quoteText(body?.text ?? original.preview ?? '', intro) },
        inReplyTo: threading.inReplyTo,
        references: threading.references,
        original,
      };
    }
  }
}

function rememberRecipients(list: readonly Recipient[]): void {
  const recent = getSetting<readonly Recipient[]>('mail.recent_recipients') ?? [];
  const fresh = list.map((item) => item.email.toLowerCase());
  void setSetting('mail.recent_recipients', [...list, ...recent.filter((item) => !fresh.includes(item.email.toLowerCase()))].slice(0, RECENT_MAX));
}

function signatureOf(identity: Identity | null): { html: string; text: string } | null {
  if (!identity) return null;
  const html = (identity.htmlSignature ?? '').trim();
  const text = (identity.textSignature ?? '').trim();
  if (!html && !text) return null;
  return { html: html || escapeHtml(text).replace(/\n/g, '<br>'), text: text || htmlToText(html) };
}

const FONTS: Readonly<Record<string, string>> = { sans: "Arial, Helvetica, sans-serif", serif: "Georgia, 'Times New Roman', serif", mono: "'Courier New', Courier, monospace" };
const SIZES: Readonly<Record<string, string>> = { small: '13px', normal: '14px', large: '17px' };

/** The writing font and size (settings), for the editor and for what is sent. */
function composeStyle(): string {
  return `font-family:${FONTS[getSetting<string>('mail.compose_font')] ?? FONTS.sans};font-size:${SIZES[getSetting<string>('mail.compose_size')] ?? SIZES.normal}`;
}

/** Send-later presets: later today, tomorrow morning, next Monday. */
function presets(now = Date.now()): { id: string; label: string; at: number }[] {
  const zone = localTimeZone();
  const today = todayIn(zone, now);
  const at = (date: PlainDate, hour: number) => toInstant(date, { hour, minute: 0 }, zone);
  const out: { id: string; label: string; at: number }[] = [];
  const evening = at(today, 18);
  if (evening - now > 3600_000) out.push({ id: 'evening', label: t('mail.later.thisEvening'), at: evening });
  out.push({ id: 'morning', label: t('mail.later.tomorrowMorning'), at: at(addDays(today, 1), 8) });
  out.push({ id: 'afternoon', label: t('mail.later.tomorrowAfternoon'), at: at(addDays(today, 1), 13) });
  const weekday = new Date(now).getDay();
  const toMonday = ((8 - weekday) % 7) || 7;
  out.push({ id: 'monday', label: t('mail.later.monday'), at: at(addDays(today, toMonday), 8) });
  return out;
}

function LaterDialog({ open, onClose, onPick }: Readonly<{ open: boolean; onClose: () => void; onPick: (at: number) => void }>) {
  const zone = localTimeZone();
  const [date, setDate] = useState<PlainDate | null>(addDays(todayIn(zone), 1));
  const [time, setTime] = useState<PlainTime | null>({ hour: 8, minute: 0 });
  const at = date && time ? toInstant(date, time, zone) : null;
  const past = at !== null && at <= Date.now();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('mail.later.title')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.later.cancel')}
          </Button>
          <Button variant="primary" disabled={at === null || past} onClick={() => at !== null && onPick(at)}>
            {t('mail.later.schedule')}
          </Button>
        </>
      }
    >
      <div class="grid gap-3">
        <DateField label={t('mail.later.date')} value={date} onValue={setDate} min={todayIn(zone)} prefer="future" />
        <TimeField label={t('mail.later.time')} value={time} onValue={setTime} step={30} error={past ? t('mail.later.past') : null} />
        {at !== null && !past ? <p class="text-sm opacity-75">{t('mail.later.when', { when: formatInstant(at, { dateStyle: 'full', timeStyle: 'short' }) })}</p> : null}
      </div>
    </Dialog>
  );
}

export interface ComposerProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly onClose: () => void;
}

export function Composer({ route, accounts, sets, onClose }: Readonly<ComposerProps>) {
  const size = useBreakpoint();
  const me = useMe();
  const target = useMemo(() => readCompose(route.compose), [route.compose]);
  const primary = accounts.find((account) => account.isPrimary) ?? accounts[0];
  const [initial, setInitial] = useState<Initial | null>(null);
  const [failed, setFailed] = useState(false);
  const [account, setAccount] = useState<string>(target?.account ?? route.account ?? primary?.id ?? '');
  const identities = useIdentities(account);
  const [identityId, setIdentityId] = useState<string | null>(null);
  const [to, setTo] = useState<readonly Recipient[]>([]);
  const [cc, setCc] = useState<readonly Recipient[]>([]);
  const [bcc, setBcc] = useState<readonly Recipient[]>([]);
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [uploads, setUploads] = useState<readonly Upload[]>([]);
  const [plain, setPlain] = useState(() => getSetting<string>('mail.compose_format') === 'text');
  const [text, setText] = useState('');
  const [includeQuote, setIncludeQuote] = useState(true);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [withSignature, setWithSignature] = useState(() => getSetting<boolean>('mail.signature_auto'));
  const [receipt, setReceipt] = useState(() => getSetting<boolean>('mail.ask_receipt'));
  const [priority, setPriority] = useState<'high' | 'normal' | 'low'>('normal');
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [sending, setSending] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [, setTick] = useState(0);
  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<MailEditor | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const saver = useRef<DraftSaver | null>(null);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const imageParts = useRef(new Map<string, { blobId: string; cid: string; type: string; name: string; size: number }>());
  const mine = myAddresses();
  const set = sets.get(account);
  const drafts = set?.byRole.get('drafts')?.id ?? null;
  const sent = set?.byRole.get('sent')?.id ?? null;
  const accountInfo = accounts.find((item) => item.id === account) ?? primary;
  const identity = identities.find((item) => item.id === identityId) ?? null;
  const signature = signatureOf(identity);
  const ownDomains = useMemo(() => new Set(identities.map((item) => (item.email ?? '').split('@')[1]?.toLowerCase() ?? '').filter(Boolean)), [identities]);
  const others = target?.emailId && target.account ? repliersOf(target.account, target.emailId) : [];

  // Load what the composer starts with.
  useEffect(() => {
    if (!target) return;
    let live = true;
    setInitial(null);
    setFailed(false);
    prepare(target, route.account ?? primary?.id ?? '', mine).then(
      (ready) => {
        if (!live) return;
        setInitial(ready);
        setAccount(ready.account);
        setTo(ready.to);
        setCc(ready.cc);
        setBcc(ready.bcc);
        setShowCc(ready.cc.length > 0);
        setShowBcc(ready.bcc.length > 0);
        setSubject(ready.subject);
        setUploads(ready.attachments);
        setText(htmlToText(ready.html));
        setIdentityId(ready.identityId);
        dirty.current = false;
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [route.compose]);

  // The identity: the one the original was sent to, else the first.
  useEffect(() => {
    if (!identities.length || (identityId && identities.some((item) => item.id === identityId))) return;
    setIdentityId(pickIdentity(identities, initial?.original ?? null)?.id ?? null);
  }, [identities, initial]);

  // The draft saver, once the Drafts folder is known.
  useEffect(() => {
    if (!drafts || !initial) return;
    saver.current = new DraftSaver(account, { drafts, sent }, initial.draftId);
  }, [account, drafts, initial]);

  // TipTap, loaded only now.
  useEffect(() => {
    if (plain || !initial || !editorHost.current) return undefined;
    let destroyed = false;
    void import('./editor').then(({ createEditor }) => {
      if (destroyed || !editorHost.current) return;
      editor.current = createEditor({
        element: editorHost.current,
        html: initial.html,
        placeholder: t('mail.compose.placeholder'),
        label: t('mail.compose.body'),
        dir: getSetting<'auto' | 'ltr' | 'rtl'>('mail.compose_direction') ?? 'auto',
        spellcheck: true,
        lang: getSetting<string>('mail.compose_language') ?? '',
        onChange: () => changed(),
        onImage: (file) => inlineImage(file),
        onFiles: (files) => void addFiles(files),
        onSubmit: () => void send(null),
      });
      editor.current.onState(() => setTick((count) => count + 1));
      setEditorReady(true);
      if (to.length && target?.mode !== 'forward') editor.current.focus('start');
    });
    return () => {
      destroyed = true;
      editor.current?.destroy();
      editor.current = null;
      setEditorReady(false);
    };
  }, [plain, initial]);

  // Tell others in a shared mailbox that I'm replying.
  useEffect(() => {
    if (!target?.emailId || !target.account || !['reply', 'replyAll', 'forward'].includes(target.mode)) return undefined;
    const shared = accounts.find((item) => item.id === target.account);
    if (!shared || shared.isPersonal) return undefined;
    return announceReply(target.account, target.emailId);
  }, [target?.emailId]);

  // Save when leaving.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (dirty.current) void saveNow();
    },
    [],
  );

  function changed(): void {
    dirty.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void saveNow(), AUTOSAVE_MS);
  }

  function buildDraft(): Draft {
    const sig = withSignature && signature ? signature : null;
    const delimiter = getSetting<boolean>('mail.signature_delimiter');
    const placement = getSetting<string>('mail.signature_placement');
    const quote = includeQuote ? initial?.quote ?? null : null;
    let html: string | null = null;
    let bodyText: string;
    const ownHtml = plain ? escapeHtml(text).replace(/\r?\n/g, '<br>') : (editor.current?.getHTML() ?? '');
    const ownText = plain ? text : (editor.current?.getText() ?? text);
    const sigHtml = sig ? `<div class="aird-signature">${delimiter ? '-- <br>' : ''}${sig.html}</div>` : '';
    const sigText = sig ? `${delimiter ? '-- \n' : ''}${sig.text}` : '';
    const footer = getSetting<{ html: string; text: string } | null>('mail.company_signature');
    const footerHtml = footer?.text ? `<div class="aird-footer">${footer.html}</div>` : '';
    const styled = ownHtml && !plain ? `<div style="${composeStyle()}">${ownHtml}</div>` : ownHtml;
    const parts = placement === 'bottom' ? [styled, quote?.html ?? '', sigHtml, footerHtml] : [styled, sigHtml, quote?.html ?? '', footerHtml];
    const textParts = placement === 'bottom' ? [ownText, quote?.text ?? '', sigText, footer?.text ?? ''] : [ownText, sigText, quote?.text ?? '', footer?.text ?? ''];
    bodyText = textParts.filter(Boolean).join('\n\n');
    if (!plain) {
      html = parts.filter(Boolean).join('<br>');
      // Inline images: their object URLs become cid: references.
      for (const [url, part] of imageParts.current) html = html.split(url).join(`cid:${part.cid}`);
    }
    const files: Part[] = uploads.filter((item) => item.blobId).map((item) => ({ blobId: item.blobId ?? '', type: item.type, name: item.name, size: item.size, ...(item.cid ? { cid: item.cid } : {}) }));
    const inline: Part[] = plain ? [] : [...imageParts.current.entries()].filter(([url]) => html?.includes(`cid:${imageParts.current.get(url)?.cid}`)).map(([, part]) => ({ blobId: part.blobId, type: part.type, name: part.name, size: part.size, cid: part.cid }));
    const fromAddress: Recipient = identity ? { ...(identity.name ? { name: identity.name } : {}), email: identity.email ?? '' } : { email: me?.mail.primary ?? '' };
    const sharedAccount = accountInfo && !accountInfo.isPersonal;
    const senderAddress = sharedAccount && me?.mail.primary && me.mail.primary.toLowerCase() !== fromAddress.email.toLowerCase() && (getSetting<Readonly<Record<string, string>>>('mail.send_mode') ?? {})[account] === 'behalf' ? { email: me.mail.primary, ...(me.user.displayName ? { name: me.user.displayName } : {}) } : null;
    bodyText = bodyText.trim();
    return {
      from: fromAddress,
      sender: senderAddress,
      to,
      cc,
      bcc: [...bcc, ...(identity?.bcc ?? []).map((item) => ({ ...(item.name ? { name: item.name } : {}), email: item.email }))],
      replyTo: (identity?.replyTo ?? []).map((item) => ({ ...(item.name ? { name: item.name } : {}), email: item.email })),
      subject,
      html,
      text: bodyText,
      attachments: [...files, ...inline],
      inReplyTo: initial?.inReplyTo ?? [],
      references: initial?.references ?? [],
      receipt,
      priority,
    };
  }

  async function saveNow(): Promise<string | null> {
    if (!saver.current) return null;
    dirty.current = false;
    setSaved('saving');
    try {
      const id = await saver.current.save(buildDraft(), t('mail.compose.savingDraft'));
      setSaved('saved');
      return id;
    } catch {
      setSaved('failed');
      return null;
    }
  }

  async function inlineImage(file: File): Promise<string | null> {
    try {
      const result = await getEngine().upload(account, file);
      const url = URL.createObjectURL(file);
      const cid = `${crypto.randomUUID()}@aird`;
      imageParts.current.set(url, { blobId: result.blobId, cid, type: result.type || file.type, name: file.name, size: result.size });
      changed();
      return url;
    } catch {
      toast({ message: t('mail.compose.imageFailed', { name: file.name }), tone: 'error' });
      return null;
    }
  }

  async function addFiles(files: readonly File[]): Promise<void> {
    const limit = accountInfo?.maxSizeAttachmentsPerEmail ?? 50_000_000;
    let total = uploads.reduce((sum, item) => sum + item.size, 0);
    for (const file of files) {
      if (total + file.size > limit) {
        toast({ message: t('mail.compose.tooLarge', { name: file.name, limit: formatSize(limit) }), tone: 'error' });
        continue;
      }
      total += file.size;
      const key = crypto.randomUUID();
      const controller = new AbortController();
      setUploads((old) => [...old, { key, name: file.name, type: file.type || 'application/octet-stream', size: file.size, blobId: null, progress: 0, error: null, abort: () => controller.abort() }]);
      getEngine()
        .upload(account, file, { signal: controller.signal, onProgress: (loaded, all) => setUploads((old) => old.map((item) => (item.key === key ? { ...item, progress: all ? loaded / all : item.progress } : item))) })
        .then(
          (result) => {
            setUploads((old) => old.map((item) => (item.key === key ? { ...item, blobId: result.blobId, type: result.type || item.type, progress: 1 } : item)));
            changed();
          },
          (error: unknown) => {
            if (controller.signal.aborted) return;
            setUploads((old) => old.map((item) => (item.key === key ? { ...item, error: error instanceof Error ? error.message : t('mail.compose.uploadFailed') } : item)));
          },
        );
    }
  }

  async function checks(): Promise<boolean> {
    const all = [...to, ...cc, ...bcc];
    if (!all.length) {
      toast({ message: t('mail.compose.noRecipients'), tone: 'error' });
      return false;
    }
    if (uploads.some((item) => !item.blobId && !item.error)) {
      toast({ message: t('mail.compose.waitUploads'), tone: 'warning' });
      return false;
    }
    if (uploads.some((item) => item.error)) {
      toast({ message: t('mail.compose.failedUploads'), tone: 'error' });
      return false;
    }
    if (!subject.trim() && !(await confirmDialog({ title: t('mail.compose.noSubjectTitle'), body: t('mail.compose.noSubject'), confirmLabel: t('mail.compose.sendAnyway') }))) return false;
    const own = plain ? text : (editor.current?.getText() ?? '');
    if (getSetting<boolean>('mail.check_attachments') && !uploads.length && mentionsAttachment(`${subject}\n${own}`) && !(await confirmDialog({ title: t('mail.compose.forgotTitle'), body: t('mail.compose.forgot'), confirmLabel: t('mail.compose.sendAnyway') }))) return false;
    const outside = externalRecipients(all, ownDomains);
    if (getSetting<boolean>('mail.confirm_external') && outside.length && ownDomains.size && !(await confirmDialog({ title: t('mail.compose.externalTitle'), body: t('mail.compose.externalBody', { list: outside.map((item) => item.email).join(', ') }), confirmLabel: t('mail.compose.send') }))) return false;
    if (getSetting<boolean>('mail.confirm_send') && !(await confirmDialog({ title: t('mail.compose.confirmTitle'), body: t('mail.compose.confirmBody', { count: all.length }), confirmLabel: t('mail.compose.send') }))) return false;
    return true;
  }

  async function send(sendAt: number | null, remindDays?: number): Promise<void> {
    if (sending || !accountInfo || !identity) {
      if (!identity) toast({ message: t('mail.compose.noIdentity'), tone: 'error' });
      return;
    }
    if (!accountInfo.canSubmit) {
      toast({ message: t('mail.compose.cannotSend'), tone: 'error' });
      return;
    }
    if (!(await checks())) return;
    setSending(true);
    clearTimeout(timer.current);
    try {
      const draft = buildDraft();
      const emailId = await saver.current?.save(draft, t('mail.compose.savingDraft'));
      if (!emailId || !drafts) throw new Error(t('mail.compose.saveFailed'));
      const label = t('mail.compose.sendingLabel', { subject: subject || t('mail.list.noSubject') });
      const undoSeconds = Math.max(0, getSetting<number>('mail.undo_send') ?? 10);
      const result = await sendDraft({ account, identityId: identity.id, emailId, draft, boxes: { drafts, sent }, undoSeconds, serverHold: accountInfo.maxDelayedSend, sendAt, label });
      dirty.current = false;
      rememberRecipients([...to, ...cc, ...bcc]);
      const original = initial?.original;
      if (original && target && ['reply', 'replyAll', 'forward', 'redirect'].includes(target.mode)) {
        const keyword = target.mode === 'forward' || target.mode === 'redirect' ? KEYWORD.forwarded : KEYWORD.answered;
        const patch: Record<string, unknown> = { [`keywords/${keyword}`]: true };
        const replying = target.mode === 'reply' || target.mode === 'replyAll';
        if (replying && getSetting<boolean>('mail.mark_read_on_reply')) patch['keywords/$seen'] = true;
        const inbox = set?.byRole.get('inbox')?.id;
        const archive = set?.byRole.get('archive')?.id;
        if (replying && getSetting<boolean>('mail.archive_on_reply') && inbox && archive && original.mailboxIds?.[inbox]) {
          patch[`mailboxIds/${inbox}`] = null;
          patch[`mailboxIds/${archive}`] = true;
        }
        applyUpdates(account, new Map([[original.id, patch]]), label);
      }
      if (remindDays) void followUp(account, emailId, Date.now() + remindDays * 86_400_000).catch(() => toast({ message: t('mail.compose.reminderFailed'), tone: 'warning' }));
      const message = sendAt ? t('mail.compose.scheduled', { when: formatInstant(sendAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('mail.compose.sent');
      toast({
        message,
        tone: 'success',
        timeoutMs: sendAt ? 8000 : Math.max(5000, undoSeconds * 1000),
        undo: async () => {
          await result.undo();
          go(route, { compose: `draft:${account}:${emailId}` });
          toast({ message: sendAt ? t('mail.compose.unscheduled') : t('mail.compose.unsent'), tone: 'info' });
        },
      });
      saver.current = null;
      onClose();
    } catch (error) {
      toast({ message: t('mail.compose.sendFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
    } finally {
      setSending(false);
    }
  }

  async function discard(): Promise<void> {
    clearTimeout(timer.current);
    dirty.current = false;
    const handle = await saver.current?.discard(t('mail.compose.discarded'));
    saver.current = null;
    onClose();
    toast({ message: t('mail.compose.discarded'), tone: 'info', ...(handle ? { undo: () => handle.undo() } : {}) });
  }

  function insertTemplate(template: Template): void {
    const first = to[0];
    const fields: Readonly<Record<string, string>> = {
      name: first?.name ?? first?.email ?? '',
      first_name: (first?.name ?? '').split(/\s+/)[0] ?? '',
      my_name: identity?.name || me?.user.displayName || '',
      date: formatInstant(Date.now(), { dateStyle: 'long' }),
    };
    const fill = (value: string, html: boolean) => value.replace(/\{\{\s*(name|first_name|my_name|date)\s*\}\}/g, (_, key: string) => (html ? escapeHtml(fields[key] ?? '') : (fields[key] ?? '')));
    template = { ...template, subject: fill(template.subject, false), html: fill(template.html, true) };
    if (template.identityId && identities.some((item) => item.id === template.identityId)) setIdentityId(template.identityId);
    if (template.subject && !subject) setSubject(template.subject);
    if (template.to && !to.length) setTo(parseRecipientsSafe(template.to));
    if (template.cc) {
      setCc(parseRecipientsSafe(template.cc));
      setShowCc(true);
    }
    if (plain) setText((old) => `${old}${old ? '\n' : ''}${htmlToText(template.html)}`);
    else editor.current?.insertHTML(template.html);
    const list = getSetting<readonly Template[]>('mail.templates') ?? [];
    void setSetting('mail.templates', list.map((item) => (item.id === template.id ? { ...item, usedAt: Date.now() } : item)));
    changed();
  }

  if (!target) return null;
  if (failed) {
    return (
      <div class="mail-composer">
        <p class="p-4">{t('mail.compose.loadFailed')}</p>
        <Button onClick={onClose}>{t('mail.compose.close')}</Button>
      </div>
    );
  }

  const templates = [...(getSetting<readonly Template[]>('mail.templates') ?? [])].sort((a, b) => Number(b.favourite ?? false) - Number(a.favourite ?? false) || (b.usedAt ?? 0) - (a.usedAt ?? 0));
  const sendable = accounts.filter((item) => item.canSubmit);
  const title = target.mode === 'reply' || target.mode === 'replyAll' ? t('mail.compose.replyTitle') : target.mode === 'forward' ? t('mail.compose.forwardTitle') : t('mail.compose.newTitle');
  const toolbar: { id: string; icon: string; label: string; active: boolean; run: () => void }[] = editorReady && editor.current
    ? [
        { id: 'bold', icon: 'bold', label: t('mail.format.bold'), active: editor.current.isActive('bold'), run: () => editor.current?.toggle('bold') },
        { id: 'italic', icon: 'italic', label: t('mail.format.italic'), active: editor.current.isActive('italic'), run: () => editor.current?.toggle('italic') },
        { id: 'underline', icon: 'underline', label: t('mail.format.underline'), active: editor.current.isActive('underline'), run: () => editor.current?.toggle('underline') },
        { id: 'strike', icon: 'strikethrough', label: t('mail.format.strike'), active: editor.current.isActive('strike'), run: () => editor.current?.toggle('strike') },
        { id: 'bullet', icon: 'list', label: t('mail.format.bullets'), active: editor.current.isActive('bulletList'), run: () => editor.current?.list('bullet') },
        { id: 'ordered', icon: 'list-ordered', label: t('mail.format.numbers'), active: editor.current.isActive('orderedList'), run: () => editor.current?.list('ordered') },
        { id: 'quote', icon: 'text-quote', label: t('mail.format.quote'), active: editor.current.isActive('blockquote'), run: () => editor.current?.quote() },
        {
          id: 'link',
          icon: 'link',
          label: t('mail.format.link'),
          active: editor.current.isActive('link'),
          run: () =>
            void promptDialog({ title: t('mail.format.link'), label: t('mail.format.linkUrl'), value: editor.current?.linkAt() ?? 'https://', confirmLabel: t('mail.format.apply') }).then((href) => {
              if (href !== null) editor.current?.link(href.trim() || null);
            }),
        },
      ]
    : [];
  const moreFormat: MenuEntry[] = editorReady
    ? [
        { id: 'h1', label: t('mail.format.heading'), icon: 'heading', run: () => editor.current?.heading(2) },
        { id: 'p', label: t('mail.format.paragraph'), icon: 'pilcrow', run: () => editor.current?.heading(null) },
        { id: 'code', label: t('mail.format.code'), icon: 'code', run: () => editor.current?.codeBlock() },
        { id: 'table', label: t('mail.format.table'), icon: 'table', run: () => editor.current?.table() },
        { kind: 'separator' },
        { id: 'left', label: t('mail.format.alignLeft'), icon: 'align-left', run: () => editor.current?.align('left') },
        { id: 'center', label: t('mail.format.alignCenter'), icon: 'align-center', run: () => editor.current?.align('center') },
        { id: 'right', label: t('mail.format.alignRight'), icon: 'align-right', run: () => editor.current?.align('right') },
        { kind: 'separator' },
        { id: 'highlight', label: t('mail.format.highlight'), icon: 'highlighter', run: () => editor.current?.toggle('highlight') },
        {
          id: 'size',
          label: t('mail.format.size'),
          icon: 'a-large-small',
          items: [
            { id: 'small', label: t('mail.format.small'), run: () => editor.current?.fontSize('0.85em') },
            { id: 'normal', label: t('mail.format.normal'), run: () => editor.current?.fontSize(null) },
            { id: 'large', label: t('mail.format.large'), run: () => editor.current?.fontSize('1.25em') },
            { id: 'huge', label: t('mail.format.huge'), run: () => editor.current?.fontSize('1.75em') },
          ],
        },
        {
          id: 'font',
          label: t('mail.format.font'),
          icon: 'type',
          items: [
            { id: 'sans', label: t('mail.format.sans'), run: () => editor.current?.fontFamily(null) },
            { id: 'serif', label: t('mail.format.serif'), run: () => editor.current?.fontFamily('Georgia, serif') },
            { id: 'mono', label: t('mail.format.mono'), run: () => editor.current?.fontFamily('ui-monospace, monospace') },
          ],
        },
        { id: 'clear', label: t('mail.format.clear'), icon: 'remove-formatting', run: () => editor.current?.clearFormatting() },
      ]
    : [];

  const options: MenuEntry[] = [
    { id: 'plain', label: plain ? t('mail.compose.richText') : t('mail.compose.plainText'), icon: 'type', run: () => setPlain(!plain) },
    { id: 'signature', label: t('mail.compose.signature'), checked: withSignature, disabled: !signature, run: () => setWithSignature(!withSignature) },
    { id: 'receipt', label: t('mail.compose.askReceipt'), checked: receipt, run: () => setReceipt(!receipt) },
    {
      id: 'priority',
      label: t('mail.compose.priority'),
      items: (['high', 'normal', 'low'] as const).map((value) => ({ id: value, label: t(`mail.compose.priority.${value}`), checked: priority === value, run: () => setPriority(value) })),
    },
    ...(templates.length
      ? [
          { kind: 'separator' as const },
          { id: 'templates', label: t('mail.compose.templates'), icon: 'file-text', items: templates.slice(0, 20).map((template) => ({ id: template.id, label: template.name, ...(template.category ? { hint: template.category } : {}), run: () => insertTemplate(template) })) },
        ]
      : []),
    {
      id: 'saveTemplate',
      label: t('mail.compose.saveTemplate'),
      icon: 'file-plus',
      run: async () => {
        const name = await promptDialog({ title: t('mail.compose.saveTemplate'), label: t('mail.templates.name'), value: subject, confirmLabel: t('mail.templates.save') });
        if (!name?.trim()) return;
        const list = getSetting<readonly Template[]>('mail.templates') ?? [];
        const html = plain ? escapeHtml(text).replace(/\n/g, '<br>') : (editor.current?.getHTML() ?? '');
        await setSetting('mail.templates', [...list, { id: crypto.randomUUID(), name: name.trim(), subject, html }]);
        toast({ message: t('mail.templates.saved', { name: name.trim() }), tone: 'success' });
      },
    },
    { kind: 'separator' },
    { id: 'discard', label: t('mail.compose.discard'), icon: 'trash', danger: true, run: () => void discard() },
  ];

  const laterEntries: MenuEntry[] = [
    { kind: 'heading', label: t('mail.later.heading') },
    ...presets().map((preset) => ({ id: preset.id, label: preset.label, hint: formatInstant(preset.at, { weekday: 'short', hour: 'numeric', minute: '2-digit' }), icon: 'clock', run: () => void send(preset.at) })),
    { id: 'custom', label: t('mail.later.custom'), icon: 'calendar-clock', run: () => setLaterOpen(true) },
    { kind: 'separator' },
    { kind: 'heading', label: t('mail.followUp.heading') },
    ...[1, 3, 7].map((days) => ({ id: `remind-${days}`, label: t('mail.followUp.sendRemind', { count: days }), icon: 'bell-ring', run: () => void send(null, days) })),
  ];

  return (
    <section
      class={cx('mail-composer', size === 'phone' && 'mail-composer-phone')}
      aria-label={title}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
      }}
      onDrop={(event) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (!files.length) return;
        event.preventDefault();
        void addFiles(files);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void send(null);
        }
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          void saveNow().finally(onClose);
        }
      }}
    >
      <header class="mail-composer-head">
        <h2 class="mail-composer-title">{title}</h2>
        <span class="mail-composer-saved" aria-live="polite">
          {saved === 'saving' ? t('mail.compose.saving') : saved === 'saved' ? t('mail.compose.saved') : saved === 'failed' ? t('mail.compose.saveFailedShort') : ''}
        </span>
        <IconButton icon="x" label={t('mail.compose.close')} onClick={() => void saveNow().finally(onClose)} />
      </header>
      {!initial ? (
        <div class="p-6">
          <Spinner label={t('mail.compose.loading')} />
        </div>
      ) : (
        <div class="mail-composer-body">
          {others.length ? (
            <div class="mail-banner mail-banner-warning" role="status">
              <Icon name="users" size={16} />
              <span class="mail-banner-text">{t('mail.compose.othersReplying', { names: others.map((person) => person.user.name ?? person.user.username ?? '').join(', ') })}</span>
            </div>
          ) : null}
          <div class="mail-field-row">
            <label class="mail-recipients-label" for="mail-from">
              {t('mail.compose.from')}
            </label>
            <select
              id="mail-from"
              class="select select-sm select-ghost mail-from"
              value={`${account}|${identityId ?? ''}`}
              onChange={(event) => {
                const [nextAccount = account, nextIdentity = ''] = event.currentTarget.value.split('|');
                setAccount(nextAccount);
                setIdentityId(nextIdentity || null);
                changed();
              }}
            >
              {sendable.map((item) =>
                item.id === account ? (
                  identities.map((choice) => (
                    <option key={choice.id} value={`${item.id}|${choice.id}`}>
                      {choice.name ? `${choice.name} <${choice.email}>` : choice.email}
                    </option>
                  ))
                ) : (
                  <option key={item.id} value={`${item.id}|`}>
                    {item.name}
                  </option>
                ),
              )}
            </select>
          </div>
          <Recipients
            label={t('mail.compose.to')}
            value={to}
            onChange={(value) => {
              setTo(value);
              changed();
            }}
            ownDomains={ownDomains}
            autoFocus={!to.length}
            trailing={
              <span class="mail-cc-toggles">
                {!showCc ? (
                  <button type="button" class="mail-link-btn" onClick={() => setShowCc(true)}>
                    {t('mail.compose.cc')}
                  </button>
                ) : null}
                {!showBcc ? (
                  <button type="button" class="mail-link-btn" onClick={() => setShowBcc(true)}>
                    {t('mail.compose.bcc')}
                  </button>
                ) : null}
              </span>
            }
          />
          {showCc ? (
            <Recipients
              label={t('mail.compose.cc')}
              value={cc}
              onChange={(value) => {
                setCc(value);
                changed();
              }}
              ownDomains={ownDomains}
            />
          ) : null}
          {showBcc ? (
            <Recipients
              label={t('mail.compose.bcc')}
              value={bcc}
              onChange={(value) => {
                setBcc(value);
                changed();
              }}
              ownDomains={ownDomains}
            />
          ) : null}
          <TextField
            class="mail-subject-field"
            label={t('mail.compose.subject')}
            hideLabel
            placeholder={t('mail.compose.subject')}
            value={subject}
            onValue={(value) => {
              setSubject(value);
              changed();
            }}
          />
          {!plain ? (
            <div class="mail-format-bar" role="toolbar" aria-label={t('mail.format.toolbar')}>
              {toolbar.map((item) => (
                <IconButton key={item.id} icon={item.icon} label={item.label} pressed={item.active} size="xs" onClick={item.run} />
              ))}
              {moreFormat.length ? <MenuButton icon="more-horizontal" size="xs" label={t('mail.format.more')} entries={moreFormat} /> : null}
              {editorReady ? (
                <>
                  <IconButton icon="undo-2" label={t('mail.format.undo')} size="xs" onClick={() => editor.current?.undo()} />
                  <IconButton icon="redo-2" label={t('mail.format.redo')} size="xs" onClick={() => editor.current?.redo()} />
                </>
              ) : null}
            </div>
          ) : null}
          {plain ? (
            <TextArea
              class="mail-plain-editor"
              label={t('mail.compose.body')}
              hideLabel
              rows={12}
              maxRows={40}
              value={text}
              onValue={(value) => {
                setText(value);
                changed();
              }}
            />
          ) : (
            <div class="mail-editor" ref={editorHost} style={composeStyle()}>
              {!editorReady ? <span class="mail-editor-wait">{t('mail.compose.loadingEditor')}</span> : null}
            </div>
          )}
          {signature && withSignature ? (
            <div class="mail-signature-preview" aria-label={t('mail.compose.signature')}>
              <span class="mail-signature-label">{t('mail.compose.signature')}</span>
              <pre class="mail-signature-text">{signature.text}</pre>
            </div>
          ) : null}
          {initial.quote ? (
            <div class="mail-quote-box">
              <button type="button" class="mail-quote-toggle" aria-expanded={quoteOpen} onClick={() => setQuoteOpen(!quoteOpen)}>
                <Icon name={quoteOpen ? 'chevron-down' : 'chevron-right'} size={14} />
                {target.mode === 'forward' ? t('mail.compose.forwardedMessage') : t('mail.compose.quotedText')}
              </button>
              <label class="mail-quote-include">
                <input type="checkbox" class="checkbox checkbox-xs" checked={includeQuote} onChange={() => setIncludeQuote(!includeQuote)} />
                {t('mail.compose.includeQuote')}
              </label>
              {quoteOpen ? <pre class="mail-quote-text">{initial.quote.text}</pre> : null}
            </div>
          ) : null}
          {uploads.length ? (
            <ul class="mail-uploads" aria-label={t('mail.compose.attachments')}>
              {uploads.map((item) => (
                <li key={item.key} class={cx('mail-upload', item.error && 'mail-upload-failed')}>
                  <Icon name={fileIcon(item.type, item.name)} size={16} />
                  <span class="mail-upload-name">{item.name}</span>
                  <span class="mail-upload-size">{formatSize(item.size)}</span>
                  {!item.blobId && !item.error ? <progress class="progress progress-primary w-20" value={item.progress} max={1} aria-label={t('mail.compose.uploading', { name: item.name })} /> : null}
                  {item.error ? <span class="text-error text-xs">{item.error}</span> : null}
                  <IconButton
                    icon="x"
                    size="xs"
                    label={t('mail.compose.removeAttachment', { name: item.name })}
                    onClick={() => {
                      item.abort?.();
                      setUploads((old) => old.filter((one) => one.key !== item.key));
                      changed();
                    }}
                  />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
      <footer class="mail-composer-foot">
        <div class="join">
          <Button variant="primary" class="join-item" icon="send" busy={sending} disabled={!initial} onClick={() => send(null)}>
            {t('mail.compose.send')}
          </Button>
          <MenuButton icon="chevron-down" variant="primary" class="join-item" label={t('mail.later.menu')} entries={laterEntries} disabled={!initial || sending} />
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          class="hidden"
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = '';
            void addFiles(files);
          }}
        />
        <IconButton icon="paperclip" label={t('mail.compose.attach')} onClick={() => fileInput.current?.click()} />
        <IconButton icon="hard-drive" label={t('mail.compose.attachFromFiles')} onClick={() => setFilesOpen(true)} />
        <MenuButton icon="more-vertical" label={t('mail.compose.options')} entries={options} />
        <span class="flex-1" />
        <IconButton icon="trash" label={t('mail.compose.discard')} onClick={() => void discard()} />
      </footer>
      <LaterDialog
        open={laterOpen}
        onClose={() => setLaterOpen(false)}
        onPick={(at) => {
          setLaterOpen(false);
          void send(at);
        }}
      />
      <FilesPicker
        open={filesOpen}
        account={account}
        onClose={() => setFilesOpen(false)}
        onAttached={(parts: readonly MailFileAttached[]) => {
          setUploads((old) => [...old, ...parts.map((part) => ({ key: part.blobId, name: part.name, type: part.type, size: part.size, blobId: part.blobId, progress: 1, error: null }))]);
          changed();
        }}
      />
    </section>
  );
}

function parseRecipientsSafe(text: string): Recipient[] {
  return text
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const match = /^(.*?)<([^>]+)>$/.exec(item);
      return match ? { name: (match[1] ?? '').trim().replace(/^"|"$/g, ''), email: (match[2] ?? '').trim() } : { email: item };
    });
}
