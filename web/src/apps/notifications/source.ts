// Notifications as an engine source, for its live topic only (runs in the
// engine worker). The engine subscribes the page's socket to the topics of
// the sources a page uses; the always-on layer uses this one (an empty watch,
// data/store.ts followTopic), so every tab follows topic 'notifications'.
//
// The items themselves are not engine records: they come from the paged
// /api/next/notifications calls (data/api.ts), and the frames, which carry no
// data, are read on the page (data/store.ts followLive).
import type { GetResult, SourceDef } from '@engine/source';

export const NOTIFICATIONS_TOPIC = 'notifications';

const source: SourceDef = {
  id: 'notifications',
  // Nothing is cached here: a watch with no ids never asks, and anything else finds nothing.
  get: (_ctx, request): Promise<GetResult> => Promise.resolve({ list: [], notFound: [...request.ids], state: null }),
  topics: () => [NOTIFICATIONS_TOPIC],
  // The page reads these frames itself; the engine has nothing to sync.
  fromLive: () => null,
};

export default source;
