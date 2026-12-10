// Keep records loaded while a component shows them.
import { useLayoutEffect, useMemo } from 'preact/hooks';
import { getEngine, type LiveWatch, type Where } from '@engine';

/** Watch several records at once; returns the watch's state (loading, ready, error). */
export function useWatch(where: Where | null, ids: readonly string[], properties?: readonly string[]): LiveWatch['state']['value'] | null {
  const key = where ? JSON.stringify([where.source, where.account, where.type, ids, properties ?? null]) : '';
  const watch = useMemo(() => (where && ids.length ? getEngine().watch(where, ids, properties) : null), [key]);
  useLayoutEffect(() => () => watch?.close(), [watch]);
  return watch ? watch.state.value : null;
}
