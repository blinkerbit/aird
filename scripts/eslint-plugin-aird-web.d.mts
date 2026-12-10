// Types for the local ESLint plugin next to this file, for tests that load it
// (web/tests/lint-boundaries.test.ts).
import type { ESLint } from 'eslint';

declare const plugin: ESLint.Plugin;
export default plugin;
