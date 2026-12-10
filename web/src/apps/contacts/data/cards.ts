// Every card of an account, loaded whole: Stalwart sorts cards only by date,
// so names are sorted, grouped and filtered here. The query asks for up to
// 500 at a time and then for the rest.
import { useEffect, useRef } from 'preact/hooks';
import { getEngine, useQuery, type EngineErrorInfo, type Where } from '@engine';
import { CARD_TYPE, type Card } from '../model/card';

export interface CardsState {
  readonly cards: readonly Card[];
  readonly byId: ReadonlyMap<string, Card>;
  /** Card by uid, for group members and related people. */
  readonly byUid: ReadonlyMap<string, Card>;
  readonly status: 'loading' | 'ready' | 'error';
  readonly error: EngineErrorInfo | null;
  /** Shown from the cache; the server hasn't confirmed it yet. */
  readonly stale: boolean;
  readonly total: number | null;
  readonly refresh: () => void;
}

export function cardWhere(account: string): Where {
  return { source: 'jmap', account, type: CARD_TYPE };
}

const PAGE = 500;

function sameList(a: readonly Card[], b: readonly Card[]): boolean {
  return a.length === b.length && a.every((card, index) => card === b[index]);
}

export function useCards(account: string | null): CardsState {
  const where = account ? cardWhere(account) : null;
  const view = useQuery(where ? { ...where, pageSize: PAGE } : null);
  const total = view.total;
  useEffect(() => {
    if (total !== null && total > 0) view.show(0, total);
  }, [account, total]);

  const engine = getEngine();
  const next: Card[] = [];
  const seen = new Set<string>();
  for (const id of view.ids) {
    if (!id || seen.has(id) || !where) continue;
    seen.add(id);
    const record = engine.record<Card>(where, id).value;
    if (record) next.push(record);
  }
  for (const record of view.pending) if (!seen.has(record.id)) next.push(record);

  // Keep the same array while nothing changed, so sorting and filtering run only on change.
  const previous = useRef<{ cards: readonly Card[]; byId: Map<string, Card>; byUid: Map<string, Card> }>({ cards: [], byId: new Map(), byUid: new Map() });
  if (!sameList(previous.current.cards, next)) {
    previous.current = {
      cards: next,
      byId: new Map(next.map((card) => [card.id, card])),
      byUid: new Map(next.filter((card) => card.uid).map((card) => [card.uid ?? '', card])),
    };
  }
  const { cards, byId, byUid } = previous.current;
  return { cards, byId, byUid, status: view.status, error: view.error, stale: view.stale, total, refresh: () => view.refresh() };
}
