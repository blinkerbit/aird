// Reader tools that work on the shown message: print (a clean page with the
// headers and the attachment list, in a frame that may open the print dialog
// and nothing else), and read aloud with the spoken words highlighted, a
// choice of voice and speed, pause and stop.
import { signal } from '@preact/signals';
import { t, getSetting } from '@shell';
import { formatSize } from '@lib/files';
import type { Email, EmailBodyPart } from '../data/types';
import { escapeHtml } from '../data/bodies';
import { addressLabel, fullTime } from '../list/MailRow';
import { likelyInline } from './attachments-data';
import { frameCsp } from './frame';

export function headerBlock(email: Email): string {
  const who = (list: Email['to']) => (list ?? []).map((address) => escapeHtml(`${addressLabel(address)} <${address.email}>`)).join(', ');
  const when = email.sentAt ?? email.receivedAt;
  const rows: [string, string][] = [
    [t('mail.details.from'), who(email.from)],
    [t('mail.details.replyTo'), who(email.replyTo)],
    [t('mail.details.to'), who(email.to)],
    [t('mail.details.cc'), who(email.cc)],
    [t('mail.details.date'), when ? escapeHtml(fullTime(Date.parse(when))) : ''],
  ];
  return `<h1>${escapeHtml(email.subject ?? '')}</h1><table class="head">${rows
    .filter(([, value]) => value)
    .map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`)
    .join('')}</table><hr>`;
}

/** The files attached (not the pictures the body shows), by name and size. */
export function attachmentBlock(parts: readonly EmailBodyPart[] | undefined, shown?: ReadonlySet<string> | null): string {
  const files = (parts ?? []).filter((part) => part.blobId && (shown ? !shown.has(part.blobId) : !likelyInline(part)));
  if (!files.length) return '';
  const items = files.map((part) => `<li>${escapeHtml(part.name || t('mail.attachment.unnamed'))} <span class="size">(${escapeHtml(formatSize(part.size ?? 0))})</span></li>`).join('');
  return `<hr><section class="files"><h2>${escapeHtml(t('mail.attachment.label', { count: files.length }))}</h2><ul>${items}</ul></section>`;
}

const PRINT_CSS =
  'body{font-family:system-ui,sans-serif;margin:1.5cm}h1{font-size:18pt;margin:0 0 8pt}table.head{font-size:10pt;margin-bottom:8pt}' +
  'table.head th{text-align:left;padding-right:12pt;vertical-align:top;color:GrayText}details{display:block}details>summary{display:none}' +
  // Held-back pictures stay out of print too; paused ones print as their still.
  'img[data-aird-held]{display:none!important}.files h2{font-size:11pt;margin:8pt 0 4pt}.files ul{margin:0;padding-left:16pt;font-size:10pt}.files .size{color:GrayText}@page{margin:1.5cm}';

/** The page printMessage prints (exported for tests). */
export function printPage(email: Email, frameDoc: Document | null, shown?: ReadonlySet<string> | null): string {
  const body = frameDoc?.body?.innerHTML ?? escapeHtml(email.preview ?? '');
  const styles = [...(frameDoc?.querySelectorAll('style') ?? [])].map((node) => node.textContent ?? '').join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${frameCsp(location.origin)}"><title>${escapeHtml(email.subject ?? '')}</title><style>${styles.replace(/<\/style/gi, '<\\/style')}</style><style>${PRINT_CSS}</style></head><body>${headerBlock(email)}${body}${attachmentBlock(email.attachments, shown)}</body></html>`;
}

/** Print one message: its headers, body and attachment list, nothing of Aird around it. */
export function printMessage(_account: string, email: Email, frameDoc: Document | null, shown?: ReadonlySet<string> | null): void {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;inset:auto;width:0;height:0;border:0;opacity:0;';
  frame.srcdoc = printPage(email, frameDoc, shown);
  frame.addEventListener('load', () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 1000);
  });
  document.body.append(frame);
}

// ── Read aloud ───────────────────────────────────────────────────────────

export interface Speaking {
  /** The message being read (its row key). */
  readonly key: string;
  readonly paused: boolean;
}

/** What is being read aloud now, for the reader's read-aloud bar. */
export const speaking = signal<Speaking | null>(null);

export const SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

interface Session {
  readonly key: string;
  readonly doc: Document | null;
  readonly nodes: readonly Text[];
  /** Where each node starts in `text`. */
  readonly starts: readonly number[];
  /** Everything spoken: the subject, then the words of the body. */
  readonly text: string;
  /** Where the body starts in `text`. */
  readonly lead: number;
  /** The last word reached, so a new voice or speed carries on from there. */
  at: number;
  /** The utterance speaking now; events from older ones (cancelled) are ignored. */
  utterance: SpeechSynthesisUtterance | null;
}

let session: Session | null = null;

export function canReadAloud(): boolean {
  return typeof globalThis.speechSynthesis !== 'undefined' && typeof globalThis.SpeechSynthesisUtterance !== 'undefined';
}

/** The voices this browser has (an empty list until it has loaded them). */
export function voices(): readonly SpeechSynthesisVoice[] {
  try {
    return globalThis.speechSynthesis?.getVoices() ?? [];
  } catch {
    return [];
  }
}

function clearHighlight(doc: Document | null): void {
  try {
    doc?.defaultView?.CSS.highlights.delete('aird-speaking');
  } catch {
    // Highlights are a nicety.
  }
}

export function stopReading(): void {
  const was = session;
  session = null;
  speaking.value = null;
  if (!was) return;
  was.utterance = null;
  globalThis.speechSynthesis?.cancel();
  clearHighlight(was.doc);
}

/** The words to speak, node by node, leaving out folded quotes and styles. */
function textNodes(doc: Document | null): Text[] {
  const root = doc?.body;
  if (!root || !doc) return [];
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest('details:not([open]), style, summary') || !node.textContent?.trim() ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

function highlight(state: Session, at: number, charLength: number): void {
  const doc = state.doc;
  const body = at - state.lead;
  if (!doc || body < 0) return;
  let index = state.starts.findIndex((start, i) => body >= start && body < (state.starts[i + 1] ?? Number.POSITIVE_INFINITY));
  if (index < 0) index = state.nodes.length - 1;
  const node = state.nodes[index];
  if (!node) return;
  const local = body - (state.starts[index] ?? 0);
  const length = charLength || /\S+/.exec((node.textContent ?? '').slice(local))?.[0].length || 1;
  try {
    const range = doc.createRange();
    range.setStart(node, Math.min(local, node.length));
    range.setEnd(node, Math.min(local + length, node.length));
    const win = doc.defaultView;
    if (win?.CSS.highlights && 'Highlight' in win) win.CSS.highlights.set('aird-speaking', new win.Highlight(range));
    node.parentElement?.scrollIntoView({ block: 'nearest' });
  } catch {
    // Highlighting is a nicety; speech goes on.
  }
}

/** Speak from a place in the text with the chosen voice and speed. */
function speakFrom(state: Session, from: number): void {
  const synth = globalThis.speechSynthesis;
  // Start at the beginning of a word.
  const start = Math.max(0, state.text.lastIndexOf(' ', from) + 1);
  const utterance = new SpeechSynthesisUtterance(state.text.slice(start));
  utterance.rate = getSetting<number>('mail.read_rate') || 1;
  const wanted = getSetting<string>('mail.read_voice');
  const voice = wanted ? voices().find((item) => item.voiceURI === wanted) : undefined;
  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang;
  }
  utterance.onboundary = (event) => {
    if (state.utterance !== utterance || event.name !== 'word') return;
    state.at = start + event.charIndex;
    highlight(state, state.at, event.charLength);
  };
  const finish = () => {
    if (session === state && state.utterance === utterance) stopReading();
  };
  utterance.onend = finish;
  utterance.onerror = finish;
  state.utterance = utterance;
  synth.cancel();
  synth.speak(utterance);
  // A paused synthesizer keeps new speech paused too.
  synth.resume();
}

/** Read the message aloud, highlighting each word as it's spoken; again stops. */
export function readAloud(doc: Document | null, email: Email, key = email.id): void {
  if (!canReadAloud()) return;
  if (session) {
    const same = session.key === key;
    stopReading();
    if (same) return;
  }
  const nodes = textNodes(doc);
  const starts: number[] = [];
  let offset = 0;
  for (const node of nodes) {
    starts.push(offset);
    offset += (node.textContent ?? '').length + 1;
  }
  const subject = email.subject ?? '';
  const body = nodes.length ? nodes.map((node) => node.textContent ?? '').join(' ') : (email.preview ?? '');
  const state: Session = { key, doc, nodes, starts, text: `${subject}. ${body}`, lead: subject.length + 2, at: 0, utterance: null };
  session = state;
  speaking.value = { key, paused: false };
  speakFrom(state, 0);
}

export function pauseReading(): void {
  if (!session || speaking.value?.paused) return;
  globalThis.speechSynthesis?.pause();
  speaking.value = { key: session.key, paused: true };
}

export function resumeReading(): void {
  if (!session || !speaking.value?.paused) return;
  globalThis.speechSynthesis?.resume();
  speaking.value = { key: session.key, paused: false };
}

/** A new voice or speed: carry on from the last word with it. */
export function restartReading(): void {
  if (!session) return;
  speaking.value = { key: session.key, paused: false };
  speakFrom(session, session.at);
}
