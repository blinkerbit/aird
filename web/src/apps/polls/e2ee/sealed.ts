// End-to-end polls on this device (docs/build-notes/e2ee-built-E.md). A poll is the space
// poll:<id>; the server keeps its sealed fields as given:
//
//   question             the question
//   option:<optionId>    each option's label (option ids are made here)
//
// Votes, counts, people and the closing time stay readable. The engine keeps
// records sealed; the page opens them here, once per value for the tab
// (`shown` answers at once and re-renders its reader when a value opens), and
// remembers what this device sealed so its own writes never wait.
// lib/e2ee loads only when there is something sealed to open or to seal.
import { signal } from '@preact/signals';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { useMe } from '@shell';

export const QUESTION_FIELD = 'question';
export const optionField = (optionId: string) => `option:${optionId}`;
export const pollSpace = (pollId: string) => `poll:${pollId}`;

const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
export const LOCKED = '🔒';
const SETTLE_MS = 8_000;

export function looksSealed(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

export function e2eeFlag(): boolean {
  return useMe()?.flags['e2ee'] === true;
}

let settling: Promise<void> | null = null;

function settle(lib: E2EELib): Promise<void> {
  settling ??= new Promise<void>((done) => {
    let stop: (() => void) | null = null;
    const finish = () => {
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      done();
    };
    const timer = setTimeout(finish, SETTLE_MS);
    stop = lib.e2ee.state.subscribe((state) => {
      if (state !== 'disabled') finish();
    });
  });
  return settling;
}

export async function keysOn(): Promise<E2EELib | null> {
  if (!e2eeFlag()) return null;
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    return null;
  }
  if (lib.e2ee.state.value === 'disabled') await settle(lib);
  return lib.e2ee.state.value === 'on' ? lib : null;
}

const opened = signal<ReadonlyMap<string, string>>(new Map());
const opening = new Set<string>();
let queue: { space: string; field: string; sealed: string }[] = [];
/** The pass opening what is queued (it takes what is queued meanwhile too); null when none runs. */
let flushing: Promise<void> | null = null;

export function remember(sealed: string, plain: string): void {
  if (opened.peek().get(sealed) === plain) return;
  opened.value = new Map(opened.peek()).set(sealed, plain);
}

async function drain(): Promise<void> {
  while (queue.length) {
    const batch = queue;
    queue = [];
    const lib = await keysOn();
    const next = new Map(opened.peek());
    for (const job of batch) {
      let plain = LOCKED;
      if (lib) {
        try {
          plain = await lib.space(job.space).open(job.field, job.sealed);
        } catch {
          plain = LOCKED;
        }
      }
      opening.delete(job.sealed);
      next.set(job.sealed, plain);
    }
    opened.value = next;
  }
}

/** Open what is queued; a pass already running is waited for (it takes the new jobs too). */
function flush(): Promise<void> {
  flushing ??= drain().finally(() => {
    flushing = null;
  });
  return flushing;
}

function ask(space: string, field: string, value: string): void {
  if (opening.has(value)) return;
  opening.add(value);
  queue.push({ space, field, sealed: value });
  queueMicrotask(() => void flush());
}

/** `value` itself when plain; its text once open; '' while it opens; LOCKED when this device can't open it. */
export function shown(space: string, field: string, value: string): string {
  if (!looksSealed(value)) return value;
  const got = opened.value.get(value);
  if (got !== undefined) return got;
  ask(space, field, value);
  return '';
}

/** Open a value now (outside a component): plain text, or LOCKED. */
export async function openNow(space: string, field: string, value: string): Promise<string> {
  if (!looksSealed(value)) return value;
  const got = opened.peek().get(value);
  if (got !== undefined) return got;
  ask(space, field, value);
  await flush();
  return opened.peek().get(value) ?? LOCKED;
}

export function forgetOpened(): void {
  opened.value = new Map();
  opening.clear();
  queue = [];
  settling = null;
}
