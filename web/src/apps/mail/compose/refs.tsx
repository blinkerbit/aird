// References in the composer (docs/references-plan.md, "Mail: chips outside
// Aird are links"). Every sign works as you write: the suggestions drop in at
// the cursor, Ctrl/⌘+K opens the picker, and a pick becomes a chip (rich
// text) or a token (plain text). "@" still puts the person in To.
//
// Nothing is shared or announced while it's a draft: "Let people here see
// it?" and "Give people here access?" are asked at the pick (the people are
// the recipients inside Aird) but only acted on once the mail is sent. At send:
//
//   const refs = await composerRefs.prepare();          // the links, the mentions
//   const draft = buildDraft(undefined, refs);           // chips → pill links
//   … sendDraft …
//   const undo = await refs.after(account, emailId);     // uses, then shares
//
// and Undo send takes the uses and shares back.
import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { SIGNS, type RefAccessAnswer, type RefOption, type RefPlace, type RefToken, type ResolvedRef } from '@contracts/refs';
import { confirmDialog } from '@kit/dialog';
import { pointAnchor } from '@kit/popover';
import { accessQuestions, isSealedText, LOCKED, openTitle, RefGuide, RefPicker, useRefInput, useRefSuggest } from '@kit/ref';
import { toast } from '@kit/toast';
import { setUses, shareRef, unshareRef } from '@lib/refs/api';
import { refsUser } from '@lib/refs/config';
import { noteUse } from '@lib/refs/frecency';
import { mailLabel, PILL_STYLE, refUrl, toMailText, type RefLookup } from '@lib/refs/mail';
import { findTokens, refKey, splitRefs, tokenText } from '@lib/refs/parse';
import { kindDef, mintName } from '@lib/refs/registry';
import { resolveNow } from '@lib/refs/resolve';
import { t } from '@shell';
import { copyAttachments } from '../refs';
import type { MailEditor, RefQuery } from './editor';
import { shareFile } from './large';
import type { Recipient } from './model';
import type { ChipAttrs } from './ref-node';

export const PLACE_KIND = 'mail.email';
const PUBLIC_DAYS = 30;

const isPerson = (kind: string): boolean => kind === 'person' || kind === 'contact';
const lower = (value: string | undefined | null): string => (value ?? '').trim().toLowerCase();
const domainOf = (address: string): string => lower(address.split('@').pop());

/** A person's address: the one the directory or the contact gave, else their mailbox here (username@our domain). */
export function addressFor(option: RefOption, domain: string): string {
  const given = option.avatar?.email?.trim();
  if (given) return given;
  if (option.kind === 'person' && domain && /^[A-Za-z0-9._-]+$/.test(option.id)) return `${option.id.toLowerCase()}@${domain}`;
  return '';
}

/** The chip for a picked option. */
export function chipFor(option: RefOption, name: string, domain: string): ChipAttrs {
  return { kind: option.kind, name, title: option.title, email: isPerson(option.kind) ? addressFor(option, domain) : '', target: option.kind === 'file' ? option.id : '' };
}

/** The Aird usernames among these addresses (addresses of our own mail domain whose name is a person here). */
export async function airdPeople(addresses: readonly string[], domains: ReadonlySet<string>, known: Map<string, string | null>): Promise<Map<string, string | null>> {
  const asks: { readonly address: string; readonly token: RefToken }[] = [];
  for (const address of new Set(addresses.map(lower))) {
    if (!address || known.has(address)) continue;
    // Other domains are outside Aird.
    if (!domains.has(domainOf(address))) {
      known.set(address, null);
      continue;
    }
    const local = address.slice(0, address.lastIndexOf('@'));
    if (/^[a-z0-9._-]{1,64}$/.test(local)) asks.push({ address, token: { kind: 'person', name: local } });
    else known.set(address, null);
  }
  if (!asks.length) return known;
  let found: readonly ResolvedRef[];
  try {
    found = await resolveNow(asks.map((ask) => ask.token));
  } catch {
    return known;
  }
  asks.forEach(({ address }, index) => {
    const item = found[index];
    known.set(address, item?.state === 'ok' && item.kind === 'person' ? (item.entity?.id ?? item.name) : null);
  });
  return known;
}

/** What the send needs from the references: how to write the parts, who is mentioned, and what to do once it's sent. */
export interface SendRefs {
  readonly html: (own: string) => string;
  readonly text: (own: string) => string;
  /** Addresses @mentioned (the model keeps those still in To or Cc). */
  readonly mentions: readonly string[];
  /** The mail went: record where the references are used, then make the shares asked for. Returns how to take it back. */
  readonly after: (account: string, emailId: string) => Promise<() => Promise<void>>;
}

interface Mention {
  readonly title: string;
  readonly email: string;
}

/** The send's lookup: the server's answers, with a chip's own title where the server has none for this person. */
export function sendLookup(resolved: ReadonlyMap<string, ResolvedRef>, chips: readonly ChipAttrs[]): RefLookup {
  const titles = new Map(chips.filter((chip) => chip.name && chip.title).map((chip) => [refKey(chip), chip.title]));
  return (token) => {
    const key = refKey(token);
    const found = resolved.get(key);
    const title = titles.get(key);
    if (!title || (found && (found.state === 'ok' || found.title.trim()))) return found ?? null;
    // Gone stays text, but reads as its title; one the server didn't name keeps the title the chip had.
    if (found) return { ...found, title };
    return { kind: token.kind, name: token.name, state: 'ok', canOpen: false, title };
  };
}

/** A pill link (or the plain label, when there is nothing to link). */
function pill(doc: Document, href: string | null, label: string): Node {
  if (!href) return doc.createTextNode(label);
  const link = doc.createElement('a');
  link.setAttribute('href', href);
  link.setAttribute('style', PILL_STYLE);
  link.textContent = label;
  return link;
}

/** Whether a reference becomes a link at all (lib/refs/mail's rule): not when gone, or unknown even to the writer. */
function linkable(resolved: ResolvedRef | null | undefined): boolean {
  if (!resolved) return true;
  if (resolved.state === 'gone') return false;
  return resolved.state === 'ok' || resolved.title.trim() !== '';
}

const look = (lookup: RefLookup, token: RefToken): ResolvedRef | null => (typeof lookup === 'function' ? (lookup(token) ?? null) : (lookup.get(refKey(token)) ?? null));

interface LinkContext {
  readonly doc: Document;
  readonly lookup: RefLookup;
  readonly publicLinks: ReadonlyMap<string, string>;
  readonly origin: string;
}

/** One reference as a pill link (plain text when gone), and a file's public link after it. */
function refNodes(ctx: LinkContext, token: RefToken, title: string): Node[] {
  const { doc } = ctx;
  const kept: ResolvedRef | null = title ? { ...token, state: 'ok', canOpen: false, title } : null;
  const resolved = look(ctx.lookup, token) ?? kept;
  const parts: Node[] = [pill(doc, linkable(resolved) ? refUrl(token, ctx.origin) : null, mailLabel(token, resolved))];
  const open = ctx.publicLinks.get(refKey(token));
  if (!open) return parts;
  const link = doc.createElement('a');
  link.setAttribute('href', open);
  link.textContent = t('mail.refs.publicLink');
  return [...parts, doc.createTextNode(' ('), link, doc.createTextNode(')')];
}

/** What one chip span becomes. */
function chipNodes(ctx: LinkContext, span: Element): Node[] {
  const raw = span.getAttribute('data-aird-ref') ?? '';
  const at = raw.indexOf(':');
  const kind = raw.slice(0, at) as RefToken['kind'];
  const name = raw.slice(at + 1);
  const title = span.getAttribute('data-title') ?? '';
  const email = span.getAttribute('data-email') ?? '';
  if (isPerson(kind) && email) return [pill(ctx.doc, `mailto:${email}`, `@${title || email}`)];
  if (name && kind in SIGNS) return refNodes(ctx, { kind, name }, title);
  return [ctx.doc.createTextNode(span.textContent ?? '')];
}

/** Tokens typed (or pasted) as text, not picked: links too (not inside links or code). */
function linkTypedTokens(ctx: LinkContext): void {
  const walker = ctx.doc.createTreeWalker(ctx.doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
  for (const node of texts) {
    if (node.parentElement?.closest('a, code, pre, kbd, samp')) continue;
    const pieces = splitRefs(node.data);
    if (pieces.every((piece) => typeof piece === 'string')) continue;
    node.replaceWith(...pieces.flatMap((piece) => (typeof piece === 'string' ? [ctx.doc.createTextNode(piece)] : refNodes(ctx, piece, ''))));
  }
}

/**
 * The HTML part as sent: each chip a pill link to its /r/ page (a mention
 * with an address an Outlook-style "@Name" mailto: link), a file opened to
 * anyone also gets its public link, and tokens typed as text become links too.
 */
export function linkChipsInHtml(html: string, lookup: RefLookup, publicLinks: ReadonlyMap<string, string> = new Map(), origin: string = globalThis.location.origin): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const ctx: LinkContext = { doc, lookup, publicLinks, origin };
  for (const span of [...doc.body.querySelectorAll('span[data-aird-ref]')]) span.replaceWith(...chipNodes(ctx, span));
  linkTypedTokens(ctx);
  return doc.body.innerHTML;
}

/** The plain part as sent: "Groceries (list) <https://…/r/list/…>", a mention "@Ana <ana@example.com>". */
export function linkTokensInText(text: string, lookup: RefLookup, mentions: ReadonlyMap<string, Mention>, publicLinks: ReadonlyMap<string, string> = new Map(), origin: string = globalThis.location.origin): string {
  return splitRefs(text)
    .map((part) => {
      if (typeof part === 'string') return part;
      const mention = isPerson(part.kind) ? mentions.get(refKey(part)) : undefined;
      if (mention?.email) return `@${mention.title || mention.email} <${mention.email}>`;
      const written = toMailText(part, look(lookup, part), origin);
      const open = publicLinks.get(refKey(part));
      return open ? `${written} (${t('mail.refs.publicLink')}: ${open})` : written;
    })
    .join('');
}

/** "@Ana" chips read back from a sent mail have no token: their text is "@Name", written as "@Name <address>". */
function addressMentions(text: string, chips: readonly ChipAttrs[]): string {
  let out = text;
  for (const chip of chips) {
    if (chip.name || !chip.email) continue;
    const label = `@${chip.title}`;
    out = out.split(label).join(`${label} <${chip.email}>`);
  }
  return out;
}

export interface ComposerRefsOptions {
  readonly editor: { readonly current: MailEditor | null };
  readonly editorReady: boolean;
  readonly plainBox: RefObject<HTMLTextAreaElement | null>;
  readonly plain: boolean;
  readonly text: string;
  readonly subject: string;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  /** Our own addresses' domains (the first is our mail domain, for people picked without an address). */
  readonly domains: readonly string[];
  /** "@" picked someone: put them in To (if they aren't on the mail yet). */
  readonly onPerson: (recipient: Recipient) => void;
  readonly disabled?: boolean;
}

export interface ComposerRefs {
  readonly ui: ComponentChildren;
  /** The rich text changed or the cursor moved: look for a sign being typed. */
  readonly update: () => void;
  /** A key in the rich text: true when the suggestions (or Ctrl/⌘+K) used it. */
  readonly onKey: (event: KeyboardEvent) => boolean;
  readonly openPicker: () => void;
  /** The signs guide (ⓘ); a sign pressed there is typed where the cursor is. */
  readonly openGuide: () => void;
  /** Just before sending: the links and mentions, and what to do once it's gone. */
  readonly prepare: (options?: { readonly offline?: boolean }) => Promise<SendRefs>;
}

const isMod = (event: KeyboardEvent): boolean => event.ctrlKey || event.metaKey;

/** Text for insertHTML ('>>' is a sign). */
const escapeText = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function useComposerRefs(options: ComposerRefsOptions): ComposerRefs {
  const latest = useRef(options);
  latest.current = options;
  const [query, setQuery] = useState<RefQuery | null>(null);
  const [picker, setPicker] = useState<{ x: number; y: number } | null>(null);
  // The rich text's signs guide; it stays mounted while it closes, to hand back the sign pressed.
  const [guide, setGuide] = useState<'open' | 'closing' | null>(null);
  // Answers to the questions at a pick, acted on once the mail is sent.
  const answers = useRef<RefAccessAnswer[]>([]);
  // Address → Aird username (null: not on Aird), for the questions and the audience.
  const people = useRef(new Map<string, string | null>());
  // Mentions typed in plain text: token → who.
  const plainMentions = useRef(new Map<string, Mention>());
  // What each picked token is, for the questions at send (people added to the mail after the pick).
  const pickedOptions = useRef(new Map<string, RefOption>());
  const domains = new Set(options.domains.map(lower).filter(Boolean));
  const mainDomain = lower(options.domains[0]);

  const recipients = (): Recipient[] => [...latest.current.to, ...latest.current.cc, ...latest.current.bcc];
  const recipientKey = recipients()
    .map((recipient) => lower(recipient.email))
    .sort((a, b) => a.localeCompare(b))
    .join(',');
  useEffect(() => {
    void airdPeople(recipients().map((recipient) => recipient.email), domains, people.current);
  }, [recipientKey, options.domains.join(',')]);

  /** The recipients inside Aird, as the questions and the shares see them. */
  const audience = (): string[] => {
    const me = refsUser();
    const out = new Set<string>();
    for (const recipient of recipients()) {
      const name = people.current.get(lower(recipient.email));
      if (name && name !== me) out.add(name);
    }
    return [...out];
  };

  const place: RefPlace = {
    kind: PLACE_KIND,
    id: 'draft',
    title: options.subject || t('mail.list.noSubject'),
    people: audience,
    canShare: () => true,
    onAnswer: (answer) => {
      answers.current = [...answers.current.filter((old) => refKey(old.token) !== refKey(answer.token) || old.question !== answer.question), answer];
    },
  };

  const picked = (option: RefOption, name: string): ChipAttrs => {
    const chip = chipFor(option, name, mainDomain);
    pickedOptions.current.set(refKey({ kind: option.kind, name }), option);
    if (isPerson(option.kind) && chip.email) {
      if (option.kind === 'person') people.current.set(lower(chip.email), option.id);
      latest.current.onPerson({ ...(option.title ? { name: option.title } : {}), email: chip.email });
    }
    return chip;
  };

  // Plain text: the kit drives the textarea (suggestions, picker, paste, Backspace).
  const plainRefs = useRefInput(options.plainBox, {
    place,
    disabled: !options.plain || options.disabled,
    onPicked: ({ option, token }) => {
      const chip = picked(option, token.name);
      if (chip.email) plainMentions.current.set(refKey(token), { title: chip.title, email: chip.email });
    },
  });

  const editorQuery = (): RefQuery | null => {
    const now = latest.current;
    if (now.plain || now.disabled || !now.editorReady) return null;
    return now.editor.current?.refAt() ?? null;
  };

  const update = () => {
    const next = editorQuery();
    setQuery((old) => (old && next && old.from === next.from && old.trigger.query === next.trigger.query && old.trigger.kind === next.trigger.kind ? old : next));
  };

  // The cursor moving (arrows, clicks) changes what is being typed too.
  useEffect(() => {
    if (!options.editorReady) return undefined;
    return options.editor.current?.onState(update);
  }, [options.editorReady]);

  const finishPick = async (option: RefOption): Promise<{ chip: ChipAttrs; token: RefToken } | null> => {
    let name: string;
    try {
      name = await mintName(option);
    } catch {
      toast({ message: t('core.refs.pickFailed'), tone: 'error' });
      return null;
    }
    const token: RefToken = { kind: option.kind, name };
    noteUse(option, name);
    return { chip: picked(option, name), token };
  };

  const ask = (option: RefOption, token: RefToken) => {
    void accessQuestions(place, option, token);
  };

  const suggest = useRefSuggest({
    trigger: query?.trigger ?? null,
    anchor: query ? pointAnchor(query.left, query.bottom) : null,
    onPick: async (option) => {
      const done = await finishPick(option);
      const editor = latest.current.editor.current;
      if (!done || !editor) return;
      // The text may have moved on while the name came: find the word again.
      const now = editor.refAt();
      const range = now && query && now.from === query.from ? now : query;
      if (range) editor.insertRef(range.from, range.to, done.chip);
      else editor.insertRefHere(done.chip);
      setQuery(null);
      ask(option, done.token);
    },
    onDismiss: () => setQuery(null),
  });

  const openPicker = () => {
    if (latest.current.plain) {
      plainRefs.openPicker();
      return;
    }
    const at = latest.current.editor.current?.caretRect();
    suggest.dismiss();
    setPicker(at ? { x: at.left, y: at.bottom } : { x: globalThis.innerWidth / 2, y: globalThis.innerHeight / 3 });
  };

  const openGuide = () => {
    if (latest.current.plain) {
      plainRefs.openGuide();
      return;
    }
    suggest.dismiss();
    setGuide('open');
  };

  const onKey = (event: KeyboardEvent): boolean => {
    if (suggest.onKey(event)) return true;
    if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
      openPicker();
      return true;
    }
    return false;
  };

  // Items picked before the people inside Aird were on the mail: ask now (the answers still wait for the send).
  const askLate = async (tokens: readonly RefToken[]) => {
    await airdPeople(recipients().map((recipient) => recipient.email), domains, people.current);
    for (const token of tokens) {
      const option = pickedOptions.current.get(refKey(token));
      if (option && !answers.current.some((answer) => refKey(answer.token) === refKey(token))) await accessQuestions(place, option, token);
    }
  };

  const prepare = async ({ offline = false } = {}): Promise<SendRefs> => {
    const now = latest.current;
    const editor = now.plain ? null : now.editor.current;
    const chips = editor ? editor.chips() : [];
    const written = editor ? editor.getText('\n') : now.text;
    const tokens = findTokens(written).map(({ kind, name }) => ({ kind, name }));
    const { resolved, readable } = offline ? { resolved: new Map<string, ResolvedRef>(), readable: [] } : await resolveTokens(tokens);
    // End to end: a title opened here would go out readable; the sender says yes first (or nothing is sent).
    if (readable.length && !(await confirmReadable(readable))) throw new SendCancelled();
    if (!offline) await askLate(tokens);
    const lookup = sendLookup(resolved, chips);
    const { mentionMap, mentions } = mentionsOf(chips, plainMentions.current, written);
    const publicLinks = offline ? new Map<string, string>() : await publicFiles(chips, recipients(), domains, people.current);
    const audienceNow = audience();
    // Only what is still in the text, said yes to, for people still on the mail.
    const keep = new Set(tokens.map(refKey));
    const asked = answers.current.filter((answer) => answer.yes && keep.has(refKey(answer.token)));
    return {
      html: (own) => linkChipsInHtml(own, lookup, publicLinks),
      text: (own) => linkTokensInText(addressMentions(own, chips), lookup, mentionMap, publicLinks),
      mentions,
      after: (account, emailId) => (offline ? Promise.resolve(nothing) : afterSend(account, emailId, now.subject, tokens, audienceNow, asked)),
    };
  };

  const ui = (
    <>
      {options.plain ? plainRefs.ui : suggest.ui}
      <RefPicker
        open={!!picker}
        anchor={picker ? pointAnchor(picker.x, picker.y) : null}
        onPick={async (option) => {
          setPicker(null);
          const done = await finishPick(option);
          const editor = latest.current.editor.current;
          if (!done || !editor) return;
          editor.insertRefHere(done.chip);
          editor.focus('end');
          ask(option, done.token);
        }}
        onClose={() => setPicker(null)}
      />
      {guide ? (
        <RefGuide
          open={guide === 'open'}
          place={PLACE_KIND}
          signBar={false}
          onClose={() => setGuide('closing')}
          onClosed={() => setGuide(null)}
          onSign={(sign) => latest.current.editor.current?.insertHTML(escapeText(sign))}
        />
      ) : null}
    </>
  );

  return { ui, update, onKey, openPicker, openGuide, prepare };
}

const nothing = (): Promise<void> => Promise.resolve();

/** The sender chose not to send a mail that would carry end-to-end titles readable (nothing to report). */
export class SendCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'SendCancelled';
  }
}

export const isSendCancelled = (error: unknown): boolean => error instanceof SendCancelled;

/** "This goes out readable: '<title>' is end-to-end in Aird." for each title; true to send anyway. */
export function confirmReadable(titles: readonly string[]): Promise<boolean> {
  return confirmDialog({
    title: t('mail.refs.readableTitle'),
    body: [...new Set(titles)].map((title) => t('mail.refs.readableBody', { title })).join('\n'),
    confirmLabel: t('mail.refs.readableYes'),
    cancelLabel: t('mail.refs.readableNo'),
  });
}

/**
 * A reference's answer for the mail: a sealed title (end to end) opened here,
 * and noted in `readable`; one this device can't open is written as its token
 * only (never its ciphertext, nor the chip's title).
 */
async function forMail(item: ResolvedRef, readable: string[]): Promise<ResolvedRef> {
  if (!isSealedText(item.title)) return item;
  const title = (await openTitle(item)).trim();
  if (!title || title === LOCKED) return { ...item, title: '' };
  readable.push(title);
  return { ...item, title };
}

/** What the tokens are now (unanswered: the chips keep their own titles), and the end-to-end titles that would go out readable. */
export async function resolveTokens(tokens: readonly RefToken[]): Promise<{ resolved: Map<string, ResolvedRef>; readable: string[] }> {
  const resolved = new Map<string, ResolvedRef>();
  const readable: string[] = [];
  if (!tokens.length) return { resolved, readable };
  let found: readonly ResolvedRef[];
  try {
    found = await resolveNow(tokens);
  } catch {
    // Offline or refused: sent with the chips' titles.
    return { resolved, readable };
  }
  const opened = await Promise.all(
    tokens.map((_token, index) => {
      const item = found[index];
      return item ? forMail(item, readable) : Promise.resolve(null);
    }),
  );
  tokens.forEach((token, index) => {
    const item = opened[index];
    if (item) resolved.set(refKey(token), item);
  });
  return { resolved, readable };
}

/** Who the mail mentions: chips with an address, and plain-text mentions still in the text. */
function mentionsOf(chips: readonly ChipAttrs[], plain: ReadonlyMap<string, Mention>, written: string): { mentionMap: Map<string, Mention>; mentions: string[] } {
  const mentionMap = new Map<string, Mention>(plain);
  const mentions = new Set<string>();
  for (const chip of chips) {
    if (!isPerson(chip.kind) || !chip.email) continue;
    mentions.add(chip.email);
    if (chip.name) mentionMap.set(refKey(chip), { title: chip.title, email: chip.email });
  }
  for (const [key, who] of plain) if (written.includes(tokenText(keyToken(key)))) mentions.add(who.email);
  return { mentionMap, mentions: [...mentions] };
}

function keyToken(key: string): RefToken {
  const at = key.indexOf(':');
  return { kind: key.slice(0, at) as RefToken['kind'], name: key.slice(at + 1) };
}

/**
 * Your own files referenced in a mail to people outside Aird: ask once whether
 * anyone with the link may open them (Files' public share links). The answer
 * adds the link next to the chip; no, and only people on Aird who may open the
 * file can.
 */
export async function publicFiles(chips: readonly ChipAttrs[], recipients: readonly Recipient[], domains: ReadonlySet<string>, people: ReadonlyMap<string, string | null>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const files = chips.filter((chip) => chip.kind === 'file' && chip.name && chip.target);
  if (!files.length) return out;
  const outside = recipients.filter((recipient) => {
    const address = lower(recipient.email);
    return !domains.has(domainOf(address)) || people.get(address) === null;
  });
  if (!outside.length) return out;
  const yes = await confirmDialog({
    title: t('mail.refs.publicTitle'),
    body: t('mail.refs.publicBody', { count: files.length, people: outside.length, names: files.map((file) => file.title).join(', ') }),
    confirmLabel: t('mail.refs.publicYes'),
    cancelLabel: t('mail.refs.publicNo'),
  });
  if (!yes) return out;
  for (const file of files) {
    try {
      const link = await shareFile(file.target, { name: file.title, size: 0 }, { days: PUBLIC_DAYS, code: false });
      out.set(refKey(file), link.url);
    } catch {
      toast({ message: t('mail.refs.publicFailed', { name: file.title }), tone: 'error' });
    }
  }
  return out;
}

/** One yes, acted on now the mail went: access given, or a read-only copy shared (its id). */
async function actOn(answer: RefAccessAnswer, where: { kind: string; id: string }, audience: readonly string[]): Promise<string | null> {
  const { option, token } = answer;
  const def = await kindDef(option.kind);
  if (!def) return null;
  if (answer.question === 'access') {
    const missing = def.needsAccess ? await def.needsAccess(option, audience) : audience;
    if (missing.length && def.share) await def.share(option, missing);
    return null;
  }
  if (!def.snapshot) return null;
  const snapshot = await def.snapshot(option);
  // Mail copies its attachments one by one afterwards (up to 25 MB each); other kinds send theirs along.
  const files = option.kind !== 'mail' && def.shareFiles ? await def.shareFiles(option) : undefined;
  const id = await shareRef({ token, place: { kind: where.kind, id: where.id }, snapshot, ...(files ? { files } : {}) });
  if (id && option.kind === 'mail') await copyAttachments(option, id);
  return id || null;
}

/**
 * The mail went: where its references are used (the sender is the author,
 * the recipients inside Aird the audience), then the shares and access the
 * sender said yes to. Returns how Undo send takes it back.
 */
export async function afterSend(account: string, emailId: string, subject: string, tokens: readonly RefToken[], audience: readonly string[], asked: readonly RefAccessAnswer[]): Promise<() => Promise<void>> {
  const where = { kind: PLACE_KIND, id: `${account}/${emailId}`, title: subject || t('mail.list.noSubject') };
  const shares: string[] = [];
  if (!tokens.length) return nothing;
  try {
    await setUses(where, tokens, audience);
  } catch {
    toast({ message: t('mail.refs.usesFailed'), tone: 'warning' });
    return nothing;
  }
  for (const answer of asked) {
    try {
      const id = await actOn(answer, where, audience);
      if (id) shares.push(id);
    } catch {
      toast({ message: t('core.refs.share.failed', { title: answer.option.title }), tone: 'error' });
    }
  }
  if (shares.length) toast({ message: t('mail.refs.shared', { count: shares.length }), tone: 'success', timeoutMs: 3000 });
  return async () => {
    await Promise.all(shares.map((id) => unshareRef(id).catch(() => undefined)));
    await setUses(where, [], audience).catch(() => undefined);
  };
}
