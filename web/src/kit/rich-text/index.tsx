// Rich text written by other people (calendar descriptions, booking notes,
// contact notes), cleaned by lib/sanitize: formatting, lists, tables and links
// that open in a new tab, nothing that loads or can pass itself off as the page.
//
//   <RichText html={event.description} class="text-sm" />
//
// Mail is not rich text: it keeps its own styles in a sandboxed frame
// (createFrameSanitizer in @lib/sanitize).
import { useLayoutEffect, useRef } from 'preact/hooks';
import { richText } from '@lib/sanitize';
import { cx } from '../cx';

export function RichText({ html, class: className }: Readonly<{ html: string; class?: string }>) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.replaceChildren(richText(html));
  }, [html]);
  return <div ref={ref} class={cx('kit-rich-text', className)} />;
}
