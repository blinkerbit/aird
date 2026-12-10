// The import rule (scripts/eslint-plugin-aird-web.mjs): which web/src areas may
// import which, checked on one import at a time.
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';
import plugin from '../../scripts/eslint-plugin-aird-web.mjs';

// Not new URL('…', import.meta.url): Vite turns that form into a dev-server address.
const HERE = import.meta.url;
const SRC = new URL('../src/', HERE).pathname;
const linter = new Linter({ cwd: SRC });

/** What the rule says about `import … from spec` in web/src/<from> (plain JS, so no TS parser is needed). */
function verdict(from: string, spec: string): string {
  const messages = linter.verify(
    `import x from '${spec}';\nexport default x;\n`,
    [{ files: ['**/*.js'], plugins: { 'aird-web': plugin }, rules: { 'aird-web/boundaries': 'error' } }],
    { filename: SRC + from },
  );
  return messages.map((m) => m.message).join('\n') || 'ok';
}

describe('the import rule', () => {
  it('lets a section run its own guest page modules, not the page itself', () => {
    expect(verdict('apps/share/p2p/screen.js', '../../../public/share/p2p/engine')).toBe('ok');
    expect(verdict('apps/share/screen.js', '../../public/share/main')).toMatch(/mounts the guest page/);
    expect(verdict('apps/files/screen.js', '../../public/share/p2p/engine')).toMatch(/do not import each other/);
  });

  it('keeps sections out of guest pages', () => {
    expect(verdict('public/share/p2p/engine.js', '../../../apps/share/screen')).toMatch(/do not import their section/);
    expect(verdict('public/share/main.js', '../../apps/files/screen')).toMatch(/do not import each other/);
    expect(verdict('public/share/p2p/engine.js', '@engine/guest')).toBe('ok');
    expect(verdict('public/share/p2p/engine.js', '@engine')).toMatch(/'@engine\/guest'/);
  });

  it('keeps guest code out of data sources and workers', () => {
    expect(verdict('apps/share/source.js', '../../public/share/p2p/engine')).not.toBe('ok');
    expect(verdict('apps/share/workers/share.worker.js', '../../../public/share/p2p/engine')).not.toBe('ok');
  });
});
