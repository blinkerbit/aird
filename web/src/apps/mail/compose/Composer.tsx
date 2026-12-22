// Writing mail: new, reply, reply all, forward (inline or as attachments),
// redirect, edit as new, a draft continued or a mailto: link. Recipients as
// chips, the sending identity (with a +tag, or a shared mailbox), the rich
// editor (TipTap, loaded only here) or plain text, attachments (from the
// device or Files; big ones as share links), signatures and the company
// footer, templates, @mentions, drafts saved as you go, the checks before
// sending, undo send and send now, send later and follow-up reminders. It
// can be minimised to the "continue" bar, shown full screen or popped out.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import type { MailFileAttached } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { promptDialog, confirmDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { MenuButton } from '@kit/menu';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { useBreakpoint } from '@kit/layout';
import { DropHint } from '@kit/drop';
import { RefGuideButton } from '@kit/ref';
import { formatInstant } from '@lib/time';
import { dragGesture, getSetting, mailRefHref, pickFiles, t, useMe } from '@shell';
import { formatSize } from '@lib/files';
import { gatewayLimits, useSession, type MailAccount } from '../data/accounts';
import { escapeHtml, htmlToText } from '../data/bodies';
import { identitiesByAccount, myAddresses, useIdentities } from '../data/identities';
import { mailboxName, type MailboxSet } from '../data/mailboxes';
import type { Email, Identity } from '../data/types';
import { FolderPicker } from '../pickers/FolderPicker';
import { ask } from '../pickers/host';
import { TagPicker } from '../pickers/TagPicker';
import { WhenPicker } from '../pickers/WhenPicker';
import { deliveredTo } from '../reader/headers';
import { draftHtml } from '../e2ee/draftchips';
import { encryptSentCopy, sealForSend } from '../e2ee/hooks';
import { EncryptLock } from '../e2ee/ui';
import { draftValue, readCompose, type ComposeMode, type ComposeTarget } from '../state/compose-route';
import { announceReply } from '../state/presence';
import { go, routeUrl, type MailRoute } from '../state/route';
import { minimise, openComposer, openDraft, popOut, soloOutcome, unminimise, windowName } from '../state/windows';
import { assembleBody, signatureOf, textToParagraphs, writing, type FooterFields, type InlineImage, type Signature } from './body';
import { cannotSend, confirmAll, sendBlocker, sendQuestions } from './checks';
import type { MailEditor } from './editor';
import { attachFromFiles, splitPicked, type FromFiles } from './from-files';
import {
  REPLYING,
  asRecipient,
  chooseFrom,
  composerKeys,
  copyBlobs,
  domainsOf,
  fromFor,
  hasFormatting,
  knownTags,
  markOriginals,
  movedFiles,
  onBehalfOf,
  recipientsOf,
  rememberRecipients,
  rememberTag,
  replyOnlyIds,
  sendPresets,
  startUpload,
  uploadParts,
} from './helpers';
import { CodesDialog, LargeDialog, largeLimit, linkHtml, linkText, saveToFiles, shareFile, type LargeChoice, type ShareLink, type ShareOptions } from './large';
import { laterMenu, optionsMenu, type Awake } from './menus';
import { addressedIdentity, cleanTag, formatRecipient, withPlusTag, type Draft, type Recipient } from './model';
import { newMessageId, queueSend } from './outbox';
import { BodyEditor, CcToggles, ComposerHead, FormatBar, FromField, OthersReplying, QuoteBox, SignaturePreview, UploadList, type SaveState } from './parts';
import { prepare, type Initial, type Priority, type Upload } from './prepare';
import { Recipients, freshRecipients, type RecipientField } from './Recipients';
import { isSendCancelled, useComposerRefs, type SendRefs } from './refs';
import { RedirectForm } from './Redirect';
import { DraftSaver, followUp, sendDraft, type Sent } from './send';
import { TemplatePicker, askFields, customFields, fillTemplate, markTemplateUsed, saveAsTemplate, templateFields } from './templates';
import { nextMorning, recipientOffset } from './zone';
import type { Template } from '../settings/defs';

const AUTOSAVE_MS = 2000;
const TITLES: Partial<Readonly<Record<ComposeMode, MessageKey>>> = { reply: 'mail.compose.replyTitle', replyAll: 'mail.compose.replyTitle', forward: 'mail.compose.forwardTitle', attach: 'mail.compose.forwardTitle' };

type Outcome = 'sent' | 'scheduled' | 'saved' | 'discarded' | null;

/** The company footer as set in Addresses: optional unless it's locked. */
interface CompanyFooter extends Signature {
  readonly locked?: boolean;
}

/** Load what the composer starts with, again whenever the target changes. */
function useInitial(target: ComposeTarget, key: string | null, fallbackAccount: string, apply: (ready: Initial) => void): { initial: Initial | null; failed: boolean } {
  const [initial, setInitial] = useState<Initial | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(apply);
  latest.current = apply;
  useEffect(() => {
    let live = true;
    setInitial(null);
    setFailed(false);
    prepare(target, fallbackAccount, myAddresses()).then(
      (ready) => {
        if (!live) return;
        latest.current(ready);
        setInitial(ready);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [key]);
  return { initial, failed };
}

interface EditorCallbacks {
  readonly onChange: () => void;
  readonly onImage: (file: File) => Promise<string | null>;
  readonly onFiles: (files: readonly File[]) => void;
  readonly onSubmit: () => void;
  readonly onKey: (event: KeyboardEvent) => boolean;
  /** The editor couldn't load (offline): write in plain text instead. */
  readonly onFail: () => void;
  /** Put the cursor in the body once it's ready (the recipients are filled in already). */
  readonly focus: boolean;
}

/**
 * TipTap, loaded only when the composer needs it; starts from `seed` (a switch
 * from plain text) or the initial HTML. Until it's there, `pending` holds that
 * HTML, so a save meanwhile keeps the text instead of an empty body.
 */
function useEditor(host: { readonly current: HTMLDivElement | null }, editor: { current: MailEditor | null }, initial: Initial | null, plain: boolean, seed: { current: string | null }, callbacks: EditorCallbacks): { readonly ready: boolean; readonly pending: { readonly current: string | null } } {
  const [ready, setReady] = useState(false);
  const [, setTick] = useState(0);
  const pending = useRef<string | null>(null);
  // The editor lives longer than one render: it calls whatever the latest render passed.
  const latest = useRef(callbacks);
  latest.current = callbacks;
  useEffect(() => {
    if (plain || !initial || !host.current) return undefined;
    let destroyed = false;
    const html = seed.current ?? initial.html;
    seed.current = null;
    pending.current = html;
    import('./editor').then(
      ({ createEditor }) => {
        if (destroyed || !host.current) return;
        pending.current = null;
        const { dir, lang } = writing();
        const made = createEditor({
          element: host.current,
          html,
          placeholder: t('mail.compose.placeholder'),
          label: t('mail.compose.body'),
          dir,
          spellcheck: true,
          lang,
          onChange: () => latest.current.onChange(),
          onImage: (file) => latest.current.onImage(file),
          onFiles: (files) => latest.current.onFiles(files),
          onSubmit: () => latest.current.onSubmit(),
          onKey: (event) => latest.current.onKey(event),
        });
        editor.current = made;
        made.onState(() => setTick((count) => count + 1));
        setReady(true);
        if (latest.current.focus) made.focus('start');
      },
      () => !destroyed && latest.current.onFail(),
    );
    return () => {
      destroyed = true;
      pending.current = null;
      editor.current?.destroy();
      editor.current = null;
      setReady(false);
    };
  }, [plain, initial]);
  return { ready, pending };
}

/** Tell others in a shared mailbox that I'm replying to this message. */
function useReplyPresence(target: ComposeTarget, accounts: readonly MailAccount[]): void {
  useEffect(() => {
    if (!target.emailId || !target.account || !REPLYING.has(target.mode)) return undefined;
    const shared = accounts.find((item) => item.id === target.account);
    if (!shared || shared.isPersonal) return undefined;
    return announceReply(target.account, target.emailId);
  }, [target.emailId]);
}

/** When it's night for the first recipient now (by the clock on their last message): their next morning. */
function useAwake(account: string, first: Recipient | undefined): Awake | null {
  const [awake, setAwake] = useState<Awake | null>(null);
  useEffect(() => {
    setAwake(null);
    if (!first?.email) return undefined;
    let live = true;
    void recipientOffset(account, first.email).then((offset) => {
      const at = offset === null ? null : nextMorning(offset);
      if (live && at !== null) setAwake({ who: first.name || first.email, at });
    });
    return () => {
      live = false;
    };
  }, [account, first?.email]);
  return awake;
}

/** Save unsaved changes when the composer goes away or the page is hidden. */
function useSaveOnLeave(timer: { readonly current: ReturnType<typeof setTimeout> | undefined }, worth: { readonly current: () => boolean }, save: { readonly current: () => Promise<string | null> }): void {
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === 'hidden' && worth.current()) void save.current();
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      clearTimeout(timer.current);
      if (worth.current()) void save.current();
    };
  }, []);
}

const allowFileDrop = (event: DragEvent): boolean => !!event.dataTransfer?.types.includes('Files');

/** "Sent" (or "Scheduled for …") with Undo, which brings the draft back, and Send now, which skips the wait. */
function announceSent(sendAt: number | null, undoSeconds: number, result: Sent, onUndo: () => Promise<void>): void {
  const canUndo = sendAt !== null || undoSeconds > 0;
  toast({
    message: sendAt ? t('mail.compose.scheduled', { when: formatInstant(sendAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('mail.compose.sent'),
    tone: 'success',
    timeoutMs: sendAt ? 8000 : Math.max(5000, undoSeconds * 1000),
    ...(canUndo
      ? {
          undo: async () => {
            await result.undo();
            await onUndo();
            toast({ message: sendAt ? t('mail.compose.unscheduled') : t('mail.compose.unsent'), tone: 'info' });
          },
        }
      : {}),
    ...(sendAt === null && undoSeconds > 0
      ? {
          action: {
            label: t('mail.compose.sendNow'),
            run: async () => {
              if (await result.sendNow()) toast({ message: t('mail.compose.sentNow'), tone: 'success' });
            },
          },
        }
      : {}),
  });
}

export interface ComposerProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly onClose: () => void;
}

export function Composer(props: Readonly<ComposerProps>) {
  const target = useMemo(() => readCompose(props.route.compose), [props.route.compose]);
  if (!target) return null;
  if (target.mode === 'redirect') return <RedirectForm {...props} target={target} />;
  return <MessageComposer {...props} target={target} />;
}

function MessageComposer({ route, accounts, sets, onClose, target }: Readonly<ComposerProps & { target: ComposeTarget }>) {
  const phone = useBreakpoint() === 'phone';
  const me = useMe();
  const session = useSession();
  const primary = accounts.find((item) => item.isPrimary) ?? accounts[0];
  const [account, setAccount] = useState<string>(target.account ?? route.account ?? primary?.id ?? '');
  const identities = useIdentities(account);
  const [identityId, setIdentityId] = useState<string | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [to, setTo] = useState<readonly Recipient[]>([]);
  const [cc, setCc] = useState<readonly Recipient[]>([]);
  const [bcc, setBcc] = useState<readonly Recipient[]>([]);
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [uploads, setUploads] = useState<readonly Upload[]>([]);
  const [plain, setPlain] = useState(false);
  const [text, setText] = useState('');
  const [includeQuote, setIncludeQuote] = useState(true);
  const [withSignature, setWithSignature] = useState(true);
  const [withFooter, setWithFooter] = useState(true);
  const [receipt, setReceipt] = useState(false);
  const [priority, setPriority] = useState<Priority>('normal');
  const [dsn, setDsn] = useState(false);
  const [requireTls, setRequireTls] = useState(false);
  const [fileIn, setFileIn] = useState<string | null>(null);
  const [tags, setTags] = useState<Readonly<Record<string, true>>>({});
  const [saved, setSaved] = useState<SaveState>('idle');
  const [sending, setSending] = useState(false);
  const [dropping, setDropping] = useState(false);
  const editorHost = useRef<HTMLDivElement>(null);
  const plainBox = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<MailEditor | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const saver = useRef<DraftSaver | null>(null);
  // Savers of accounts From moved away from: their drafts go once the new one is saved.
  const leftBehind = useRef<DraftSaver[]>([]);
  // The draft continued, until the first saver takes it over.
  const firstId = useRef<string | null>(null);
  const dirty = useRef(false);
  // Set from the first click until the send is done: a second Send (a double click, two shortcuts) does nothing.
  const busy = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const imageParts = useRef(new Map<string, InlineImage>());
  // A plain-text body becoming rich starts the editor from this.
  const seed = useRef<string | null>(null);
  // Saving goes through the latest render, so a timer or the close never saves stale fields.
  const saveLatest = useRef<() => Promise<string | null>>(() => Promise.resolve(null));
  const worthSaving = useRef<() => boolean>(() => false);
  const set = sets.get(account);
  const drafts = set?.byRole.get('drafts')?.id ?? null;
  const sent = set?.byRole.get('sent')?.id ?? null;
  const accountInfo = accounts.find((item) => item.id === account) ?? primary;
  const identity = identities.find((item) => item.id === identityId) ?? null;
  const signature = signatureOf(identity);
  const footer = getSetting<CompanyFooter | null>('mail.company_signature');
  const ownDomains = useMemo(() => domainsOf(identities), [identities]);
  const awake = useAwake(account, to[0]);

  // Before the editor: on leaving this runs first, while the editor's text is still there.
  useSaveOnLeave(timer, worthSaving, saveLatest);

  const { initial, failed } = useInitial(target, route.compose, route.account ?? primary?.id ?? '', (ready) => {
    setAccount(ready.account);
    setTo(ready.to);
    setCc(ready.cc);
    setBcc(ready.bcc);
    setShowCc(ready.cc.length > 0);
    setShowBcc(ready.bcc.length > 0);
    setSubject(ready.subject);
    setUploads(ready.attachments);
    setPlain(ready.plain ?? getSetting<string>('mail.compose_format') === 'plain');
    setText(ready.text || htmlToText(ready.html));
    setWithSignature(ready.signature ?? getSetting<boolean>('mail.signature_auto') === true);
    setWithFooter(ready.footer);
    setReceipt(ready.receipt ?? getSetting<boolean>('mail.ask_receipt') === true);
    setPriority(ready.priority);
    imageParts.current = new Map(ready.images);
    firstId.current = ready.draftId;
    dirty.current = false;
  });

  // From: the draft's own, the address the message was sent to, else the account's first for new mail.
  useEffect(() => {
    if (!initial || !identities.length || identities.some((item) => item.id === identityId)) return;
    const pick = chooseFrom(identities, { fromEmail: account === initial.account ? initial.fromEmail : null, original: initial.original, mode: target.mode, replyOnly: replyOnlyIds(account), deliveredTo: initial.original ? deliveredTo(initial.original) : [] });
    setIdentityId(pick.identity?.id ?? null);
    setTag(pick.tag);
  }, [identities, initial]);

  // The draft saver, once the Drafts folder is known: one per account, the first taking over the draft continued.
  useEffect(() => {
    if (!initial || !drafts || saver.current?.account === account) return;
    const first = account === initial.account ? firstId.current : null;
    if (first) firstId.current = null;
    saver.current = new DraftSaver(account, { drafts, sent }, first);
  }, [account, drafts, initial]);

  // Opened from anywhere (the Drafts list too): it's no longer put aside.
  useEffect(() => {
    if (target.mode === 'draft' && target.account && target.emailId) unminimise(target.account, target.emailId);
  }, []);

  const { ready: editorReady, pending: editorPending } = useEditor(editorHost, editor, initial, plain, seed, {
    onChange: () => {
      changed();
      refs.update();
    },
    onImage: inlineImage,
    onFiles: addFiles,
    onSubmit: () => void send(null),
    onKey: (event) => refs.onKey(event),
    onFail: () => {
      toast({ message: t('mail.compose.editorFailed'), tone: 'warning' });
      setPlain(true);
    },
    focus: to.length > 0 && target.mode !== 'forward' && target.mode !== 'attach',
  });
  useReplyPresence(target, accounts);
  // References: every sign as you write, chips, Ctrl/⌘+K; links, mentions and shares once sent.
  const refs = useComposerRefs({
    editor,
    editorReady,
    plainBox,
    plain,
    text,
    subject,
    to,
    cc,
    bcc,
    // People here have their mailbox at our own domain.
    domains: [(me?.mail.primary ?? '').split('@').pop() ?? ''],
    onPerson: addMentioned,
    disabled: !initial,
  });

  function changed(): void {
    dirty.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void saveLatest.current(), AUTOSAVE_MS);
  }

  /** The rich text as it stands: the editor's, else (still loading) what it starts from. */
  const richHtml = (): string => editor.current?.getHTML() ?? editorPending.current ?? seed.current ?? initial?.html ?? '';

  /** What was written, without signature, quote or footer. */
  const ownText = (): string => (plain ? text : (editor.current?.getText('\n') ?? text)).trim();

  /** Nothing anyone would miss: no recipients, subject, text or files. */
  const isBlank = (): boolean => !to.length && !cc.length && !bcc.length && !subject.trim() && !ownText() && !uploads.length && !(editor.current?.getHTML() ?? '').includes('<img');

  worthSaving.current = () => dirty.current && !isBlank();

  function footerFields(from: Recipient): FooterFields {
    const name = identity?.name || me?.user.displayName || '';
    return { name, first_name: name.split(/\s+/)[0] ?? '', email: from.email, date: formatInstant(Date.now(), { dateStyle: 'long' }) };
  }

  /** The message as it stands; at send, with `sending` its references as links and the mentions header. */
  function buildDraft(messageId?: string, sending?: SendRefs): Draft {
    const from = fromFor(identity, me, tag);
    const body = assembleBody({ plain, text, editor: editor.current, html: richHtml(), signature: withSignature ? signature : null, quote: includeQuote ? (initial?.quote ?? null) : null, footer: withFooter, fields: footerFields(from), images: imageParts.current, refs: sending ?? null });
    return {
      from,
      sender: onBehalfOf(accountInfo, from, me),
      to,
      cc,
      bcc: freshRecipients([...bcc, ...(identity?.bcc ?? []).map(asRecipient)], []),
      replyTo: (identity?.replyTo ?? []).map(asRecipient),
      subject,
      // A draft saved to the server keeps end-to-end chips without their opened titles (e2ee/draftchips).
      html: sending ? body.html : draftHtml(body.html),
      text: body.text,
      attachments: [...uploadParts(uploads), ...body.inline],
      inReplyTo: initial?.inReplyTo ?? [],
      references: initial?.references ?? [],
      receipt,
      priority,
      ...(messageId ? { messageId } : {}),
      ...(sending?.mentions.length ? { mentions: sending.mentions } : {}),
    };
  }

  /** Drafts left in accounts From moved away from go, now that this one is saved. */
  const dropLeftBehind = (label: string) => {
    for (const old of leftBehind.current.splice(0)) void old.discard(label);
  };

  async function saveNow(): Promise<string | null> {
    const current = saver.current;
    if (!current) return null;
    dirty.current = false;
    setSaved('saving');
    try {
      const id = await current.save(buildDraft(), t('mail.compose.savingDraft'));
      setSaved('saved');
      dropLeftBehind(t('mail.compose.savingDraft'));
      return id;
    } catch {
      dirty.current = true;
      setSaved('failed');
      return null;
    }
  }
  saveLatest.current = saveNow;

  async function inlineImage(file: File): Promise<string | null> {
    try {
      const result = await getEngine().upload(account, file);
      const url = URL.createObjectURL(file);
      imageParts.current.set(url, { blobId: result.blobId, cid: `${crypto.randomUUID()}@aird`, type: result.type || file.type, name: file.name, size: result.size });
      changed();
      return url;
    } catch {
      toast({ message: t('mail.compose.imageFailed', { name: file.name }), tone: 'error' });
      return null;
    }
  }

  /** Bytes the message can still carry as attachments. */
  const attachRoom = (): number => (accountInfo?.maxSizeAttachmentsPerEmail || 50_000_000) - uploads.reduce((sum, item) => sum + (item.asLink ? 0 : item.size), 0);
  const uploadLimit = (): number => gatewayLimits(session)?.maxSizeUpload ?? 50_000_000;

  function addFiles(files: readonly File[]): void {
    const room = attachRoom();
    const linkFrom = largeLimit();
    let used = 0;
    const big: File[] = [];
    for (const file of files) {
      if (file.size > uploadLimit()) {
        toast({ message: t('mail.compose.tooBigToUpload', { name: file.name, limit: formatSize(uploadLimit()) }), tone: 'error' });
      } else if (file.size >= linkFrom || used + file.size > room) {
        big.push(file);
      } else {
        used += file.size;
        startUpload(account, file, setUploads, changed);
      }
    }
    if (big.length) void bigFiles(big, big.reduce((sum, file) => sum + file.size, used) <= room);
  }

  /** Files too big to attach comfortably: as share links, or attached anyway when they fit. */
  async function bigFiles(files: readonly File[], canAttach: boolean): Promise<void> {
    const choice = await ask<LargeChoice>((done) => <LargeDialog files={files.map((file) => ({ name: file.name, size: file.size }))} canAttach={canAttach} onDone={done} />);
    if (!choice) return;
    for (const file of files) {
      if (choice.kind === 'attach') startUpload(account, file, setUploads, changed);
      else startUpload(account, file, setUploads, (row) => void shareUploaded(row, choice.options), true);
    }
  }

  async function shareUploaded(row: Upload, options: ShareOptions): Promise<void> {
    try {
      const path = await saveToFiles(account, row.blobId ?? '', row.name, row.type);
      const link = await shareFile(path, { name: row.name, size: row.size }, options);
      setUploads((old) => old.filter((item) => item.key !== row.key));
      insertLinks([link]);
    } catch {
      setUploads((old) => old.map((item) => (item.key === row.key ? { ...item, blobId: null, error: t('mail.large.failed') } : item)));
    }
  }

  /** Attach from Files: what fits is attached, big files go to bigFromFiles. */
  async function attachFromFilesPicked(): Promise<void> {
    await pickFiles({
      title: t('mail.files.title'),
      confirmLabel: (count) => t('mail.files.attach', { count }),
      note: (file) => (file.size >= largeLimit() ? t('mail.files.asLink') : null),
      confirm: async (files) => {
        const { attach, link } = splitPicked(files, attachRoom(), largeLimit());
        const parts = await attachFromFiles(account, attach);
        if (parts.length) addAttached(parts);
        if (link.length) void bigFromFiles(link);
      },
    });
  }

  /** Files picked in Files that are big: shared where they are, or attached anyway. */
  async function bigFromFiles(files: readonly FromFiles[]): Promise<void> {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    const canAttach = total <= attachRoom() && files.every((file) => file.size <= uploadLimit());
    const choice = await ask<LargeChoice>((done) => <LargeDialog files={files} canAttach={canAttach} onDone={done} />);
    if (!choice) return;
    if (choice.kind === 'attach') {
      addAttached(await attachFromFiles(account, files));
      return;
    }
    const links: ShareLink[] = [];
    const failures: string[] = [];
    for (const file of files) {
      try {
        links.push(await shareFile(file.path, file, choice.options));
      } catch {
        failures.push(file.name);
      }
    }
    if (failures.length) toast({ message: t('mail.large.shareFailed', { list: failures.join(', ') }), tone: 'error' });
    insertLinks(links);
  }

  /** Share links into the text; access codes are shown to pass on separately. */
  function insertLinks(links: readonly ShareLink[]): void {
    if (!links.length) return;
    if (plain) setText((old) => `${old.trimEnd()}${old.trim() ? '\n\n' : ''}${links.map(linkText).join('\n')}\n`);
    else editor.current?.insertHTML(links.map(linkHtml).join(''));
    changed();
    const coded = links.filter((link) => link.code);
    if (coded.length) void ask<true>((done) => <CodesDialog links={coded} onDone={() => done(true)} />);
  }

  function addAttached(parts: readonly MailFileAttached[]): void {
    if (!parts.length) return;
    setUploads((old) => [...old, ...parts.map((part) => ({ key: `${part.blobId}-${crypto.randomUUID()}`, name: part.name, type: part.type, size: part.size, blobId: part.blobId, progress: 1, error: null }))]);
    changed();
  }

  function removeUpload(item: Upload): void {
    item.abort?.();
    setUploads((old) => old.filter((one) => one.key !== item.key));
    changed();
  }

  async function rename(item: Upload): Promise<void> {
    const name = (await promptDialog({ title: t('mail.compose.renameTitle'), label: t('mail.compose.fileName'), value: item.name, confirmLabel: t('mail.compose.rename'), validate: (value) => (value.trim() ? null : t('mail.compose.nameNeeded')) }))?.trim();
    if (!name || name === item.name) return;
    setUploads((old) => old.map((one) => (one.key === item.key ? { ...one, name } : one)));
    changed();
  }

  /** From moved to another account: its files are copied there, and the draft moves with the next save. */
  async function pickFrom(nextAccount: string, nextIdentity: string | null): Promise<void> {
    if (nextAccount === account) {
      setIdentityId(nextIdentity);
      setTag(null);
      changed();
      return;
    }
    if (saver.current) leftBehind.current.push(saver.current);
    else if (firstId.current && initial) leftBehind.current.push(new DraftSaver(initial.account, { drafts: '', sent: null }, firstId.current));
    firstId.current = null;
    saver.current = null;
    const previous = account;
    setAccount(nextAccount);
    setIdentityId(nextIdentity);
    setTag(null);
    setFileIn(null);
    changed();
    const ids = [...uploads.flatMap((item) => (item.blobId ? [item.blobId] : [])), ...[...imageParts.current.values()].map((image) => image.blobId)];
    if (!ids.length) return;
    let copied: ReadonlyMap<string, string> = new Map();
    try {
      copied = await copyBlobs(previous, nextAccount, ids);
    } catch {
      copied = new Map();
    }
    const moved = movedFiles(uploads, imageParts.current, copied);
    imageParts.current = moved.images;
    setUploads(moved.uploads);
    if (moved.uploads.some((item) => item.error)) toast({ message: t('mail.compose.copyFailed'), tone: 'warning' });
  }

  async function askTag(): Promise<void> {
    const answer = await promptDialog({ title: t('mail.compose.tagTitle'), label: t('mail.compose.tagLabel'), body: t('mail.compose.tagHint', { example: withPlusTag(identity?.email ?? '', 'news') }), placeholder: 'news', confirmLabel: t('mail.compose.tagUse'), validate: (value) => (cleanTag(value) ? null : t('mail.compose.tagBad')) });
    if (answer === null) return;
    setTag(cleanTag(answer));
    changed();
  }

  function pickTag(value: string | null): void {
    setTag(value);
    changed();
  }

  /** Replying from another address (or account) than the one the message was sent to. */
  function wrongFrom(): { from: string; to: string } | null {
    const original = initial?.original;
    if (!initial || !original || !REPLYING.has(target.mode) || !identity) return null;
    const addressed = addressedIdentity(identitiesByAccount.value.get(initial.account) ?? [], original, deliveredTo(original));
    const sentTo = addressed?.identity.email;
    if (!addressed || !sentTo || sentTo.startsWith('*@')) return null;
    const wanted = withPlusTag(sentTo, addressed.tag);
    const from = fromFor(identity, me, tag).email;
    return wanted.toLowerCase() === from.toLowerCase() ? null : { from, to: wanted };
  }

  async function confirmSend(): Promise<boolean> {
    const recipients = [...to, ...cc, ...bcc];
    const problem = sendBlocker(recipients.length, uploads);
    if (problem) {
      toast({ message: t(problem.key), tone: problem.tone });
      return false;
    }
    const attached = uploads.filter((item) => !item.asLink);
    return confirmAll(sendQuestions({ recipients, subject, body: ownText(), uploads: attached, carries: target.mode === 'forward' || target.mode === 'attach', ownDomains, wrongFrom: wrongFrom() }));
  }

  async function send(sendAt: number | null, remindDays?: number): Promise<void> {
    const blocked = cannotSend(accountInfo, identity);
    if (blocked) toast({ message: t(blocked), tone: 'error' });
    if (blocked || busy.current || !identity || !accountInfo) return;
    if (!saver.current || !drafts) {
      toast({ message: t('mail.error.foldersLoading'), tone: 'warning' });
      return;
    }
    busy.current = true;
    try {
      if (await confirmSend()) await deliver(accountInfo, identity, sendAt, remindDays);
    } finally {
      busy.current = false;
    }
  }

  /** What the sent copy also gets: the folder it's filed in, and tags. */
  function sentCopy(): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (fileIn) patch[`mailboxIds/${fileIn}`] = true;
    for (const keyword of Object.keys(tags)) patch[`keywords/${keyword}`] = true;
    return patch;
  }

  /** Close; a window of its own then says how it ended (one showing a message goes back to it instead). */
  function finish(outcome: Outcome): void {
    if (route.solo && !route.email) soloOutcome.value = outcome;
    onClose();
  }

  /** No connection: save (the engine sends the save once it's back) and send from the outbox then. */
  function sendLater(draft: Draft, as: Identity, sendAt: number | null, label: string, current: DraftSaver, from: MailAccount): void {
    void current.save(draft, t('mail.compose.savingDraft')).catch(() => undefined);
    queueSend({ key: crypto.randomUUID(), account, identityId: as.id, messageId: draft.messageId ?? '', boxes: { drafts: drafts ?? '', sent }, label, subject, from: draft.from, to, cc, bcc: draft.bcc, sendAt, serverHold: from.maxDelayedSend, ...(tag ? { envelopeFrom: as.email ?? '' } : {}), dsn, requireTls, file: sentCopy(), misses: 0 });
    dirty.current = false;
    saver.current = null;
    toast({ message: t('mail.compose.queuedOffline'), tone: 'info' });
    finish(sendAt ? 'scheduled' : 'sent');
  }

  async function deliver(from: MailAccount, as: Identity, sendAt: number | null, remindDays: number | undefined): Promise<void> {
    const current = saver.current;
    if (!current || !drafts || !initial) return;
    setSending(true);
    clearTimeout(timer.current);
    const label = t('mail.compose.sendingLabel', { subject: subject || t('mail.list.noSubject') });
    const boxes = { drafts, sent };
    try {
      if (!getEngine().status.value.online) {
        // Offline: the references go as links with the titles the chips have; nothing is shared.
        sendLater(buildDraft(newMessageId(fromFor(as, me, tag).email), await refs.prepare({ offline: true })), as, sendAt, label, current, from);
        return;
      }
      const sending = await refs.prepare();
      const draft = buildDraft(undefined, sending);
      const savedId = await current.save(draft, t('mail.compose.savingDraft'));
      dropLeftBehind(label);
      if (!savedId) throw new Error(t('mail.compose.saveFailed'));
      // Aird to Aird with "Encrypt my stored mail": an encrypted copy goes instead (e2ee/send).
      const emailId = await sealForSend(account, savedId, { to: draft.to, cc: draft.cc, bcc: draft.bcc, drafts });
      const undoSeconds = Math.max(0, Number(getSetting<number>('mail.undo_send') ?? 10) || 0);
      const result = await sendDraft({ account, identityId: as.id, emailId, draft, boxes, undoSeconds, serverHold: from.maxDelayedSend, sendAt, label, ...(tag ? { envelopeFrom: as.email ?? '' } : {}), dsn, requireTls, file: sentCopy() });
      dirty.current = false;
      saver.current = null;
      rememberRecipients([...to, ...cc, ...bcc]);
      if (tag) rememberTag(tag);
      const originals = initial.originals.length ? initial.originals : [initial.original].filter((email): email is Email => !!email);
      const marked = markOriginals(initial.account, sets.get(initial.account), target.mode, originals, label, fileIn && account === initial.account ? fileIn : null);
      if (remindDays) void followUp(account, emailId, Date.now() + remindDays * 86_400_000).catch(() => toast({ message: t('mail.compose.reminderFailed'), tone: 'warning' }));
      // Where its references are used, and the shares said yes to: only now it's sent (drafts share nothing).
      const takeBack = sending.after(account, emailId).catch(() => () => Promise.resolve());
      let undone = false;
      result.done.catch((error: unknown) => {
        if (!undone) toast({ message: t('mail.compose.sendFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error', action: { label: t('mail.compose.openDraft'), run: () => openDraft(account, emailId, route) } });
      });
      announceSent(sendAt, undoSeconds, result, async () => {
        undone = true;
        await marked?.undo();
        await (await takeBack)();
        openComposer(draftValue(account, emailId), route);
      });
      // "Encrypt my stored mail": the readable Sent copy is encrypted once Undo is over (e2ee/aftersend).
      encryptSentCopy(account, emailId, { encrypted: emailId !== savedId, scheduled: sendAt !== null, undoMs: undoSeconds * 1000, done: result.done });
      finish(sendAt ? 'scheduled' : 'sent');
    } catch (error) {
      // The sender said no to sending end-to-end titles readable (compose/refs): nothing went.
      if (isSendCancelled(error)) return;
      toast({ message: t('mail.compose.sendFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
    } finally {
      setSending(false);
    }
  }

  /** Throw the draft away (in every account it was saved in), with Undo. */
  async function discard(): Promise<void> {
    clearTimeout(timer.current);
    dirty.current = false;
    const current = saver.current;
    saver.current = null;
    const label = t('mail.compose.discarded');
    const [handle] = await Promise.all([current?.discard(label) ?? Promise.resolve(null), ...leftBehind.current.splice(0).map((old) => old.discard(label))]);
    finish('discarded');
    toast({ message: label, tone: 'info', ...(handle ? { undo: () => handle.undo() } : {}) });
  }

  /** Close: unsaved changes are saved (in the background); a composer left blank keeps no draft. */
  function close(): void {
    clearTimeout(timer.current);
    if (isBlank()) {
      const hadDraft = !!saver.current?.id || leftBehind.current.length > 0;
      const label = t('mail.compose.discarded');
      void saver.current?.discard(label);
      for (const old of leftBehind.current.splice(0)) void old.discard(label);
      saver.current = null;
      dirty.current = false;
      finish(hadDraft ? 'discarded' : null);
      return;
    }
    const worth = dirty.current || leftBehind.current.length > 0;
    if (worth) void saveNow();
    dirty.current = false;
    finish(worth || saver.current?.id ? 'saved' : null);
  }

  /** Save now and let this composer go (minimised or popped out); the draft's id, or null when there's nothing to keep. */
  async function putAside(): Promise<{ readonly account: string; readonly id: string } | null> {
    clearTimeout(timer.current);
    const current = saver.current;
    if (!current || isBlank()) return null;
    const id = dirty.current || !current.id ? await saveNow() : await current.settled();
    if (!id) {
      toast({ message: t('mail.compose.saveFailed'), tone: 'error' });
      return null;
    }
    return { account: current.account, id };
  }

  async function minimiseNow(): Promise<void> {
    const kept = await putAside();
    if (!kept) {
      if (isBlank()) close();
      return;
    }
    minimise({ ...kept, subject, to: [...to, ...cc].map((person) => person.name || person.email).join(', ') });
    saver.current = null;
    dirty.current = false;
    onClose();
  }

  async function popOutNow(): Promise<void> {
    const kept = await putAside();
    if (!kept) return;
    const value = draftValue(kept.account, kept.id);
    if (!popOut(routeUrl({ account: route.account, compose: value, solo: true }), windowName('compose', value), 'compose')) return;
    saver.current = null;
    dirty.current = false;
    onClose();
  }

  async function togglePlain(): Promise<void> {
    if (plain) {
      seed.current = textToParagraphs(text);
      setPlain(false);
      changed();
      return;
    }
    const html = richHtml();
    if (hasFormatting(html) && !(await confirmDialog({ title: t('mail.compose.toPlainTitle'), body: t('mail.compose.toPlain'), confirmLabel: t('mail.compose.toPlainConfirm') }))) return;
    // Still loading, the editor holds nothing new: the text is as it was.
    setText(editor.current ? editor.current.getText('\n') : text);
    seed.current = null;
    setPlain(true);
    changed();
  }

  async function pastePlain(): Promise<void> {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) editor.current?.insertHTML(textToParagraphs(clip));
    } catch {
      toast({ message: t('mail.format.pastePlainBlocked'), tone: 'info' });
    }
  }

  /** "@" picked someone: they go in To, unless they're on the mail already. */
  function addMentioned(person: Recipient): void {
    const key = person.email.toLowerCase();
    if ([...to, ...cc, ...bcc].some((item) => item.email.toLowerCase() === key)) return;
    setTo((old) => (old.some((item) => item.email.toLowerCase() === key) ? old : [...old, person]));
    toast({ message: t('mail.compose.mentionAdded', { name: person.name || person.email }), tone: 'info' });
    changed();
  }

  function move(recipient: Recipient, from: RecipientField, into: RecipientField): void {
    const setters = { to: setTo, cc: setCc, bcc: setBcc };
    const key = recipient.email.toLowerCase();
    setters[from]((old) => old.filter((item) => item.email.toLowerCase() !== key));
    setters[into]((old) => freshRecipients([...old, recipient], []));
    if (into === 'cc') setShowCc(true);
    if (into === 'bcc') setShowBcc(true);
    changed();
  }

  async function chooseFolder(): Promise<void> {
    if (fileIn) {
      setFileIn(null);
      return;
    }
    if (!set) return;
    const id = await ask<string>((done) => <FolderPicker title={t('mail.compose.fileInTitle')} set={set} exclude={new Set([drafts, sent].filter((box): box is string => !!box))} confirmLabel={t('mail.compose.fileHere')} onDone={done} />);
    if (id) setFileIn(id);
  }

  async function chooseTags(): Promise<void> {
    const changes = await ask<Readonly<Record<string, boolean>>>((done) => <TagPicker start={new Map(Object.keys(tags).map((keyword) => [keyword, 'on' as const]))} onDone={done} />);
    if (!changes) return;
    const next: Record<string, true> = { ...tags };
    for (const [keyword, on] of Object.entries(changes)) {
      if (on) next[keyword] = true;
      else delete next[keyword];
    }
    setTags(next);
  }

  function applyTemplate(template: Template): void {
    if (template.identityId && identities.some((item) => item.id === template.identityId)) setIdentityId(template.identityId);
    if (template.subject && !subject) setSubject(template.subject);
    if (template.to && !to.length) setTo(recipientsOf(template.to));
    if (template.cc) {
      setCc((old) => freshRecipients([...old, ...recipientsOf(template.cc ?? '')], []));
      setShowCc(true);
    }
    if (plain) setText((old) => `${old}${old ? '\n' : ''}${htmlToText(template.html)}`);
    else editor.current?.insertHTML(template.html);
    changed();
  }

  async function insertTemplate(): Promise<void> {
    const chosen = await ask<Template>((done) => <TemplatePicker onDone={done} />);
    if (!chosen) return;
    const known = templateFields(to[0], identity, me);
    const custom = customFields(chosen, known);
    const answers = custom.size ? await askFields(custom) : {};
    if (!answers) return;
    applyTemplate(fillTemplate(chosen, { ...known, ...answers }));
    markTemplateUsed(chosen.id);
  }

  async function customLater(): Promise<void> {
    const at = await ask<number>((done) => <WhenPicker title={t('mail.later.title')} presets={sendPresets()} onDone={done} />);
    if (at !== null) await send(at);
  }

  /** A field's change, then the autosave. */
  const edit =
    <T,>(apply: (value: T) => void) =>
    (value: T) => {
      apply(value);
      changed();
    };
  const toggle = (apply: (update: (old: boolean) => boolean) => void) => () => {
    apply((old) => !old);
    changed();
  };

  if (failed) {
    return (
      <section class="mail-composer" aria-label={t(TITLES[target.mode] ?? 'mail.compose.newTitle')}>
        <p class="p-4">{t('mail.compose.loadFailed')}</p>
        <Button onClick={onClose}>{t('mail.compose.close')}</Button>
      </section>
    );
  }

  const title = t(TITLES[target.mode] ?? 'mail.compose.newTitle');
  const liveEditor = editorReady ? editor.current : null;
  const full = route.reader === 'full';
  const options = optionsMenu({
    plain,
    withSignature,
    hasSignature: !!signature,
    footerOptional: !!footer?.text && !footer.locked,
    withFooter,
    receipt,
    priority,
    dsn,
    requireTls,
    fileIn: fileIn ? mailboxName(set?.byId.get(fileIn)) : null,
    tags: Object.keys(tags).length,
    onPlain: () => void togglePlain(),
    onSignature: toggle(setWithSignature),
    onFooter: toggle(setWithFooter),
    onReceipt: toggle(setReceipt),
    onPriority: edit(setPriority),
    onDsn: toggle(setDsn),
    onRequireTls: toggle(setRequireTls),
    onFile: chooseFolder,
    onTags: chooseTags,
    onTemplate: insertTemplate,
    onSaveTemplate: () => saveAsTemplate({ subject, html: plain ? textToParagraphs(text) : (editor.current?.getHTML() ?? ''), to: to.map(formatRecipient).join(', '), cc: cc.map(formatRecipient).join(', '), ...(identityId ? { identityId } : {}) }),
    onDiscard: () => void discard(),
  });

  return (
    <section
      class={cx('mail-composer', phone && 'mail-composer-phone', dropping && 'mail-composer-dropping')}
      aria-label={title}
      onDragOver={(event) => {
        const gesture = dragGesture.value;
        if (gesture?.kind === 'list' || gesture?.kind === 'chat') {
          event.preventDefault();
          event.stopPropagation();
          setDropping(true);
          return;
        }
        if (!allowFileDrop(event)) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(event) => {
        setDropping(false);
        const gesture = dragGesture.value;
        if (gesture?.kind === 'list' || gesture?.kind === 'chat') {
          event.preventDefault();
          event.stopPropagation();
          const ref = mailRefHref(gesture);
          if (ref) editor.current?.insertHTML(`<a href="${escapeHtml(ref.href)}">${escapeHtml(ref.title || ref.href)}</a> `);
          return;
        }
        const files = [...(event.dataTransfer?.files ?? [])];
        // The editor takes drops into the text itself (pictures go inline).
        if (event.defaultPrevented || !files.length) return;
        event.preventDefault();
        addFiles(files);
      }}
      onKeyDown={(event) => composerKeys(event, { send: () => void send(null), close, save: () => void saveNow() })}
    >
      <ComposerHead
        title={title}
        saved={saved}
        canMinimise={!route.solo}
        canFull={!route.solo && !phone}
        canPopOut={!route.solo && !phone}
        full={full}
        onMinimise={minimiseNow}
        onFull={() => go(route, { reader: full ? null : 'full' })}
        onPopOut={popOutNow}
        onClose={close}
      />
      {initial ? (
        <div class="mail-composer-body">
          <OthersReplying target={target} />
          <FromField account={account} identityId={identityId} tag={tag} accounts={accounts} identities={identities} tags={knownTags(identity, initial.original)} onPick={(next, id) => void pickFrom(next, id)} onTag={pickTag} onNewTag={() => void askTag()} />
          <Recipients
            label={t('mail.compose.to')}
            field="to"
            value={to}
            onChange={edit(setTo)}
            onMove={move}
            ownDomains={ownDomains}
            autoFocus={!to.length}
            trailing={<CcToggles showCc={showCc} showBcc={showBcc} onCc={() => setShowCc(true)} onBcc={() => setShowBcc(true)} />}
          />
          {showCc ? <Recipients label={t('mail.compose.cc')} field="cc" value={cc} onChange={edit(setCc)} onMove={move} ownDomains={ownDomains} /> : null}
          {showBcc ? <Recipients label={t('mail.compose.bcc')} field="bcc" value={bcc} onChange={edit(setBcc)} onMove={move} ownDomains={ownDomains} /> : null}
          <TextField class="mail-subject-field" label={t('mail.compose.subject')} hideLabel placeholder={t('mail.compose.subject')} value={subject} onValue={edit(setSubject)} />
          <FormatBar hidden={plain} editor={liveEditor} onPastePlain={() => void pastePlain()} />
          <BodyEditor plain={plain} text={text} onText={edit(setText)} host={editorHost} box={plainBox} ready={editorReady} />
          <SignaturePreview signature={withSignature ? signature : null} />
          <QuoteBox quote={initial.quote} forward={target.mode === 'forward'} include={includeQuote} onInclude={toggle(setIncludeQuote)} />
          <UploadList uploads={uploads} onRemove={removeUpload} onRename={(item) => void rename(item)} />
        </div>
      ) : (
        <div class="p-6">
          <Spinner label={t('mail.compose.loading')} />
        </div>
      )}
      <footer class="mail-composer-foot">
        <div class="join">
          <Button variant="primary" class="join-item" icon="send" busy={sending} disabled={!initial} onClick={() => send(null)}>
            {t('mail.compose.send')}
          </Button>
          <MenuButton icon="chevron-down" variant="primary" class="join-item" label={t('mail.later.menu')} entries={laterMenu(sendPresets(), awake, (at, days) => void send(at, days), () => void customLater())} disabled={!initial || sending} />
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          class="hidden"
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = '';
            addFiles(files);
          }}
        />
        <IconButton icon="paperclip" label={t('mail.compose.attach')} onClick={() => fileInput.current?.click()} />
        <IconButton icon="hard-drive" label={t('mail.compose.attachFromFiles')} onClick={() => void attachFromFilesPicked()} />
        <RefGuideButton onOpen={refs.openGuide} size="sm" />
        <MenuButton icon="more-vertical" label={t('mail.compose.options')} entries={options} />
        <span class="flex-1" />
        <EncryptLock account={account} to={to} cc={cc} bcc={bcc} />
        <IconButton icon="trash" label={t('mail.compose.discard')} onClick={() => void discard()} />
      </footer>
      {refs.ui}
      <DropHint shown={dropping} label={t('mail.compose.dropFiles')} icon="paperclip" />
    </section>
  );
}
