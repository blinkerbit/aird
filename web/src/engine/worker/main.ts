// The engine worker: one per tab. The page talks to it through Comlink (see
// engine/protocol.ts). Sections' data sources load here on first use.
import { expose } from 'comlink';
import { createHost } from '../host';
import { sourceLoaders } from '../sources.generated';

expose(
  createHost({
    async loadSource(id) {
      const load = sourceLoaders[id];
      return load ? (await load()).default : null;
    },
  }),
);
