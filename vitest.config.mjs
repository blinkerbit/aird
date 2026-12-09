import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));
// GOLDEN_FROM: another copy of aird/static/js, for recording the golden
// fixtures from main (scripts/record-golden.sh, tests/js/golden/).
const staticJs = process.env.GOLDEN_FROM ? path.resolve(process.env.GOLDEN_FROM) : path.join(root, 'aird/static/js');

export default defineConfig({
  resolve: {
    alias: {
      '/static/js': staticJs,
    },
  },
  test: {
    environment: 'happy-dom',
    include: ['tests/js/**/*.test.js'],
    restoreMocks: true,
    clearMocks: true,
  },
});
