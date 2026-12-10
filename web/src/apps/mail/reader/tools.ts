// Reader tools that work on the shown message: print (a clean page with the
// headers, in a frame that may open the print dialog and nothing else), and
// read aloud with the spoken words highlighted.
import { t } from '@shell';
import type { Email } from '../data/types';
import { escapeHtml } from '../data/bodies';
import { addressLabel, fullTime } from '../list/MailRow';
import { frameCsp } from './frame';

function headerBlock(email: Email): string {
  const who = (list: Email['to']) => (list ?? []).map((address) => escapeHtml(`${addressLabel(address)} <${address.email}>`)).join(', ');
  const rows: [string, string][] = [
    [t('mail.details.from'), who(email.from)],
    [t('mail.details.to'), who(email.to)],
    [t('mail.details.cc'), who(email.cc)],
    [t('mail.details.date'), email.receivedAt ? escapeHtml(fullTime(Date.parse(email.receivedAt))) : ''],
  ];
  return `<h1>${escapeHtml(email.subject ?? '')}</h1><table class="head">${rows
    .filter(([, value]) => value)
    .map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`)
    .join('')}</table><hr>`;
}

/** Print one message: its headers and body, nothing of Aird around it. */
export function printMessage(_account: string, email: Email, frameDoc: Document | null): void {
  const body = frameDoc?.body?.innerHTML ?? escapeHtml(email.preview ?? '');
  const styles = [...(frameDoc?.querySelectorAll('style') ?? [])].map((node) => node.textContent ?? '').join('\n');
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;inset:auto;width:0;height:0;border:0;opacity:0;';
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${frameCsp(location.origin)}"><title>${escapeHtml(email.subject ?? '')}</title><style>${styles}</style><style>body{font-family:system-ui,sans-serif;margin:1.5cm}h1{font-size:18pt;margin:0 0 8pt}table.head{font-size:10pt;margin-bottom:8pt}table.head th{text-align:left;padding-right:12pt;vertical-align:top;color:GrayText}details{display:block}details>summary{display:none}@page{margin:1.5cm}</style></head><body>${headerBlock(email)}${body}</body></html>`;
  frame.addEventListener('load', () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 1000);
  });
  document.body.append(frame);
}

let speaking: { doc: Document | null } | null = null;

export function stopReading(): void {
  if (!speaking) return;
  globalThis.speechSynthesis?.cancel();
  try {
    speaking.doc?.defaultView?.CSS.highlights.delete('aird-speaking');
  } catch {
    // Highlights are a nicety.
  }
  speaking = null;
}

/** Read the message aloud, highlighting each word as it's spoken. */
export function readAloud(doc: Document | null, email: Email): void {
  const synth = globalThis.speechSynthesis;
  if (!synth) return;
  if (speaking) {
    stopReading();
    return;
  }
  speaking = { doc };
  const root = doc?.body;
  const nodes: Text[] = [];
  if (root && doc) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement?.closest('details:not([open]), style, summary') || !node.textContent?.trim() ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  }
  const text = nodes.length ? nodes.map((node) => node.textContent ?? '').join(' ') : (email.preview ?? '');
  const starts: number[] = [];
  let offset = 0;
  for (const node of nodes) {
    starts.push(offset);
    offset += (node.textContent ?? '').length + 1;
  }
  const utterance = new SpeechSynthesisUtterance(`${email.subject ?? ''}. ${text}`);
  const lead = (email.subject ?? '').length + 2;
  utterance.onboundary = (event) => {
    if (!doc || event.name !== 'word') return;
    const at = event.charIndex - lead;
    if (at < 0) return;
    let index = starts.findIndex((start, i) => at >= start && at < (starts[i + 1] ?? Number.POSITIVE_INFINITY));
    if (index < 0) index = nodes.length - 1;
    const node = nodes[index];
    if (!node) return;
    const local = at - (starts[index] ?? 0);
    const length = event.charLength || /\S+/.exec((node.textContent ?? '').slice(local))?.[0].length || 1;
    try {
      const range = doc.createRange();
      range.setStart(node, Math.min(local, node.length));
      range.setEnd(node, Math.min(local + length, node.length));
      const win = doc.defaultView as (Window & typeof globalThis) | null;
      if (win?.CSS.highlights && 'Highlight' in win) win.CSS.highlights.set('aird-speaking', new win.Highlight(range));
      (node.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
    } catch {
      // Highlighting is a nicety; speech goes on.
    }
  };
  utterance.onend = () => stopReading();
  utterance.onerror = () => stopReading();
  synth.speak(utterance);
}
