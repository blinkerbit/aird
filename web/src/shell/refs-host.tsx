// The slot for the references' peek and large viewer (kit/ref/host), mounted
// once by the app. It counts as the page's host at once, and loads the host's
// chunk the first time a chip opens a peek or something opens the viewer
// (and early, once the page is idle).
import type { ComponentType } from 'preact';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import { peekState, registerRefHost, viewerState } from '@kit/ref/state';

const loadHost = () => import('@kit/ref/host').then((module) => module.RefHostView);

export function RefHostSlot() {
  useLayoutEffect(() => registerRefHost(), []);
  const wanted = peekState.value !== null || viewerState.value !== null;
  const [View, setView] = useState<ComponentType | null>(null);
  useEffect(() => {
    const idle = globalThis.requestIdleCallback ?? ((run: () => void) => setTimeout(run, 3000));
    idle(() => {
      void loadHost().catch(() => undefined);
    });
  }, []);
  useEffect(() => {
    if (!wanted || View) return;
    loadHost().then(
      (found) => setView(() => found),
      () => undefined,
    );
  }, [wanted, View]);
  return View ? <View /> : null;
}
