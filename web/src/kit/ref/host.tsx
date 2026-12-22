// The peek and the large viewer, drawn once per page. The shell mounts
// RefHostView (it counts itself as the host at once, then loads this chunk the
// first time a chip asks); a page without the shell gets mountStandaloneRefHost().
import { render } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { RefPeekHost } from './peek';
import { registerRefHost } from './state';
import { RefViewerHost } from './viewer';

/** The peek and the viewer, without counting as the host (the shell counts its slot itself). */
export function RefHostView() {
  return (
    <>
      <RefPeekHost />
      <RefViewerHost />
    </>
  );
}

/** The peek and the viewer, counted as the page's host while mounted. Tests render this. */
export function RefHost() {
  useLayoutEffect(() => registerRefHost(), []);
  return <RefHostView />;
}

let standalone: HTMLElement | null = null;

/** Mount a host of its own, for pages without the shell (guest pages, a section's tests). */
export function mountStandaloneRefHost(): void {
  if (standalone?.isConnected) return;
  standalone = document.createElement('div');
  standalone.dataset.refHost = '';
  document.body.append(standalone);
  render(<RefHost />, standalone);
}
