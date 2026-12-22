// The calendar as an engine source, for one live topic only (runs in the
// engine worker): with the Planner on, the screen opens an empty watch on
// account <username> (todos.ts followPlanner), so the page's socket follows
// planner:<username> (docs/planner-api.md §6). The frames carry no data the
// engine keeps; the screen reads them on the page and fetches its to-dos again.
// Events themselves come from JMAP, as before.
import type { GetResult, SourceDef } from '@engine/source';

export const PLANNER_TOPIC = 'planner';
export const TODO_TYPE = 'Todo';

const source: SourceDef = {
  id: 'calendar',
  // Nothing is cached here: a watch with no ids never asks, and anything else finds nothing.
  get: (_ctx, request): Promise<GetResult> => Promise.resolve({ list: [], notFound: [...request.ids], state: null }),
  topics: (account) => (account ? [`${PLANNER_TOPIC}:${account}`] : []),
  // The page reads these frames itself; the engine has nothing to sync.
  fromLive: () => null,
};

export default source;
