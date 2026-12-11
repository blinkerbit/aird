// What a dragged list or chat becomes where it is dropped. Apart from drag.ts,
// which the rail needs on first load, so these stay out of it.
import type { DragPayload } from './drag';

/** A list dropped on a chat composer. */
export function listRefText(slug: string): string {
  return `#list:${slug} `;
}

/** A chat dropped on a chat composer: a short quote and the group's name. */
export function chatRefText(title: string, quote: string): string {
  const line = quote.replace(/\s+/g, ' ').trim().slice(0, 160);
  return line ? `> ${line}\n${title}\n` : `${title}\n`;
}

/** A list or a chat dropped on a mail composer: a full link, since the mail is read elsewhere. */
export function mailRefHref(payload: DragPayload, origin: string = globalThis.location.origin): { readonly href: string; readonly title: string } | null {
  if (payload.kind === 'list') return { href: `${origin}/lists?id=${encodeURIComponent(payload.id)}`, title: payload.title };
  if (payload.kind === 'chat') return { href: `${origin}/chat?c=${encodeURIComponent(payload.id)}`, title: payload.title };
  return null;
}
