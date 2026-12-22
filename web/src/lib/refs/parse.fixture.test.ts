// The shared token fixture (tests/fixtures/ref_tokens.json): the same cases
// the server's parser (aird/next/refs/tokens.py) is tested with.
import { describe, expect, it } from 'vitest';
import { findTokens } from './parse';

interface FixtureCase {
  readonly name: string;
  readonly text: string;
  readonly tokens: ReadonlyArray<{ readonly kind: string; readonly name: string; readonly raw: string }>;
}

// Read with node's fs at run time: the fixture is outside web/ (Vite won't
// import it from there), and the web types have no node. Missing: skipped.
const HERE = import.meta.url.replace(/^file:\/\//, '');
const FIXTURE = `${HERE.slice(0, HERE.lastIndexOf('/web/src/'))}/tests/fixtures/ref_tokens.json`;
const NODE_FS = 'node:fs';

async function loadFixture(): Promise<readonly FixtureCase[] | null> {
  try {
    const fs = (await import(/* @vite-ignore */ NODE_FS)) as { readFileSync(path: string, encoding: 'utf8'): string };
    const data = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as { cases?: FixtureCase[] };
    return data.cases ?? null;
  } catch {
    return null;
  }
}

const cases = await loadFixture();

describe('the shared token fixture', () => {
  it.skipIf(cases !== null)('is not here (builder A writes it)', () => {
    expect(cases).toBeNull();
  });
  if (!cases) return;
  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(10);
  });
  for (const item of cases) {
    it(item.name, () => {
      const found = findTokens(item.text).map(({ kind, name, raw }) => ({ kind, name, raw }));
      expect(found).toEqual(item.tokens.map(({ kind, name, raw }) => ({ kind, name, raw })));
    });
  }
});
