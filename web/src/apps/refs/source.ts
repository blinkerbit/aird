// References as an engine source, for its live topic only (runs in the engine
// worker). The engine subscribes the page's socket to the topics of the
// sources a page uses; the always-on part opens an empty watch on this one, so
// every tab follows topic 'refs'. The frames carry no data: the page reads
// them (./AlwaysOn) and asks /api/refs/resolve again for the chips on screen.
import type { GetResult, SourceDef } from '@engine/source';

export const REFS_TOPIC = 'refs';

const source: SourceDef = {
  id: 'refs',
  get: (_ctx, request): Promise<GetResult> => Promise.resolve({ list: [], notFound: [...request.ids], state: null }),
  topics: () => [REFS_TOPIC],
  fromLive: () => null,
};

export default source;
