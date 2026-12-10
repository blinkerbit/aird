// Unit and component tests for the new web app (web/). The old UI's tests keep
// their own config in /vitest.config.mjs.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const web = path.dirname(fileURLToPath(import.meta.url));
const at = (p) => path.join(web, p);

export default defineConfig({
  root: web,
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  resolve: {
    alias: [
      { find: /^@contracts\/(.*)$/, replacement: at('src/contracts/$1') },
      { find: /^@kit\/(.*)$/, replacement: at('src/kit/$1') },
      { find: /^@engine$/, replacement: at('src/engine/index.ts') },
      { find: /^@engine\/(.*)$/, replacement: at('src/engine/$1') },
      { find: /^@actions$/, replacement: at('src/actions/index.ts') },
      { find: /^@query$/, replacement: at('src/query/index.ts') },
      { find: /^@shell$/, replacement: at('src/shell/api.ts') },
      { find: /^@shell\/(.*)$/, replacement: at('src/shell/$1') },
      { find: /^@lib\/(.*)$/, replacement: at('src/lib/$1') },
      { find: /^@apps\/(.*)$/, replacement: at('src/apps/$1') },
      { find: /^@legacy\/(.*)$/, replacement: at('../aird/static/js/$1') },
    ],
  },
  test: {
    environment: 'happy-dom',
    // Tests run as if the person asked for reduced motion: kit animations are
    // skipped, so timing never depends on animation frames. Playwright covers
    // real motion.
    environmentOptions: { happyDOM: { settings: { device: { prefersReducedMotion: 'reduce' } } } },
    include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
    // The server is shared with production and tests run niced: a lazy screen
    // can take seconds to load under load (the defaults are 5 s and 10 s).
    testTimeout: 20_000,
    hookTimeout: 30_000,
    restoreMocks: true,
    clearMocks: true,
  },
});
