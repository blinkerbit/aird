// Two drags share the pointer. The kind is remembered here at dragstart,
// because a browser hides custom drag types while the pointer is moving.
import { signal } from '@preact/signals';

export type DragPayload =
  | { readonly kind: 'section'; readonly section: string; readonly tileId: string | null }
  | { readonly kind: 'list'; readonly id: string; readonly slug: string; readonly title: string }
  | { readonly kind: 'chat'; readonly id: string; readonly title: string; readonly quote: string };

/** The drag in progress, or null. Set at dragstart and cleared at dragend. */
export const dragGesture = signal<DragPayload | null>(null);

export function beginDrag(payload: DragPayload, event: { dataTransfer: DataTransfer | null }): void {
  dragGesture.value = payload;
  const data = event.dataTransfer;
  if (!data) return;
  if (payload.kind === 'section') {
    data.setData('application/x-aird-section', JSON.stringify({ section: payload.section, tileId: payload.tileId }));
    data.effectAllowed = 'copy';
    return;
  }
  if (payload.kind === 'list') {
    data.setData('application/x-aird-list', payload.id);
    data.setData('application/x-aird-list-ref', JSON.stringify({ id: payload.id, slug: payload.slug, title: payload.title }));
    data.effectAllowed = 'copyMove';
    return;
  }
  data.setData('application/x-aird-chat-ref', JSON.stringify({ id: payload.id, title: payload.title, quote: payload.quote }));
  data.effectAllowed = 'copy';
}

export function endDrag(): void {
  dragGesture.value = null;
}
