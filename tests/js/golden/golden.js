// Golden tests: the kept engines' behaviour and wire formats as main has them.
//
// scripts/record-golden.sh exports main's aird/ into a scratch folder and runs
// these tests with GOLDEN_RECORD=1 and GOLDEN_FROM=<that copy of
// aird/static/js> (vitest.config.mjs points /static/js at it), which writes
// fixtures/*.json. A normal run checks today's code against those fixtures.
// Fixtures change only by recording from main again, never by hand.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));

export const RECORDING = process.env.GOLDEN_RECORD === '1';

function fixturePath(name) {
  return path.join(here, 'fixtures', `${name}.json`);
}

export function readFixture(name) {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8'));
}

export function writeFixture(name, value) {
  mkdirSync(path.join(here, 'fixtures'), { recursive: true });
  writeFileSync(fixturePath(name), `${JSON.stringify(value, null, 2)}\n`);
}

/** Record *value* from main, or check that today's code still produces it. */
export function golden(name, value) {
  if (RECORDING) writeFixture(name, value);
  else expect(value).toEqual(readFixture(name));
}

/** Folder of the aird/static/js copy under test (main's when recording). */
export function staticJsRoot() {
  return process.env.GOLDEN_FROM ? path.resolve(process.env.GOLDEN_FROM) : path.resolve(here, '../../../aird/static/js');
}

/** A repeatable Math.random (Park–Miller). */
export function seededRandom(seed = 7) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}
