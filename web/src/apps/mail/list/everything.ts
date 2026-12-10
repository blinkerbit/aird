// Every message (or conversation) a query finds, not just the rows loaded:
// "Select all 1,234 in this folder" and "Archive all" in a section. Stalwart
// answers at most 5,000 ids per query; so does this.
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine, type QuerySpec } from '@engine';
import type { Selection } from '@kit/list';
import { rowKey } from '../state/context';

/** Most ids one selection or section action takes (Stalwart's query cap). */
export const MAX_EVERYTHING = 5000;

const PAGE = 1000;

/** The ids a list query finds, in its order, up to `cap`; `total` is how many it found in all. */
export async function idsOf(spec: QuerySpec, cap = MAX_EVERYTHING): Promise<{ ids: string[]; total: number }> {
  const engine = getEngine();
  const ids: string[] = [];
  let total = 0;
  while (ids.length < cap) {
    const [answer] = await engine.jmap([
      [
        'Email/query',
        {
          accountId: spec.account,
          ...(spec.filter ? { filter: spec.filter } : {}),
          ...(spec.sort ? { sort: spec.sort } : {}),
          collapseThreads: spec.args?.collapseThreads === true,
          position: ids.length,
          limit: Math.min(PAGE, cap - ids.length),
          calculateTotal: true,
        },
      ],
    ]);
    const page = Array.isArray(answer?.ids) ? (answer.ids as unknown[]).filter((id): id is string => typeof id === 'string') : [];
    total = typeof answer?.total === 'number' ? answer.total : ids.length + page.length;
    ids.push(...page);
    if (!page.length || ids.length >= total) break;
  }
  return { ids, total };
}

/** Row keys of everything the queries find, in order, up to the cap. */
export async function keysOf(specs: readonly QuerySpec[], cap = MAX_EVERYTHING): Promise<string[]> {
  const keys: string[] = [];
  for (const spec of specs) {
    if (keys.length >= cap) break;
    const { ids } = await idsOf(spec, cap - keys.length);
    keys.push(...ids.map((id) => rowKey(spec.account, id)));
  }
  return keys;
}

export interface Everything {
  /** Every row key picked by "Select all N", or null when the ticks are just the rows ticked. */
  readonly keys: readonly string[] | null;
  readonly busy: boolean;
  /** Tick everything the list's queries find. */
  readonly pick: (specs: readonly QuerySpec[]) => Promise<void>;
}

/**
 * "Select all N in this folder": the loaded rows show ticked, the actions get
 * every key. Ticking or unticking anything by hand (or going elsewhere) drops
 * back to the rows ticked.
 */
export function useEverything(selection: Selection, listed: readonly string[]): Everything {
  const [keys, setKeys] = useState<readonly string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const written = useRef<ReadonlySet<string> | null>(null);
  const selected = selection.selected.value;
  useEffect(() => {
    if (!keys) return;
    selection.selectAll(listed);
    written.current = selection.selected.peek();
  }, [keys, listed]);
  useEffect(() => {
    if (keys && selected !== written.current) setKeys(null);
  }, [selected]);
  const pick = async (specs: readonly QuerySpec[]) => {
    setBusy(true);
    try {
      setKeys(await keysOf(specs));
    } finally {
      setBusy(false);
    }
  };
  return { keys, busy, pick };
}
