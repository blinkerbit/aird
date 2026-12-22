// The keys section as an engine source, for its live topic only (runs in the
// engine worker). lib/e2ee's followTopic opens an empty watch on it (kit/e2ee/host),
// so every tab follows topic 'keys': new grants, a device approved or removed.
// The frames carry no data; lib/e2ee reads them on the page and asks the server.
import type { GetResult, SourceDef } from '@engine/source';

export const KEYS_TOPIC = 'keys';

const source: SourceDef = {
  id: 'keys',
  get: (_ctx, request): Promise<GetResult> => Promise.resolve({ list: [], notFound: [...request.ids], state: null }),
  topics: () => [KEYS_TOPIC],
  fromLive: () => null,
};

export default source;
