// Test helpers for code that uses the engine (sections' tests import
// '@engine/testing'; production code never does).
import { Engine, startEngine } from '../page';
import type { SourceDef } from '../source-def';
import type { LiveFrame, LiveTransport } from '../types';
import { FakeJmap } from './fake-jmap';

export { FakeJmap } from './fake-jmap';
export { DEFINED_HEADER_FORMS, headerFormProblem } from './header-forms';
export type { HeaderForm } from './header-forms';
export { fakeChannels, fakeLocks } from './browser';
export { FakeWebSocket, fakeSockets } from './sockets';
export type { FakeSockets } from './sockets';
export type { FailMode, FakeJmapOptions, FakeRequest, FakeRoute } from './fake-jmap';

export interface TestEngineOptions {
  readonly server?: FakeJmap;
  readonly user?: string;
  /** Sections' data sources (they also see server.fetch through ctx.http). */
  readonly sources?: readonly SourceDef[];
  readonly locks?: LockManager | null;
  readonly channel?: ((name: string) => BroadcastChannel) | null;
  /** The live socket (see fakeSocket). */
  readonly transport?: LiveTransport | null;
}

/** A live socket the test drives: frames the engine sent, and push() for frames from the server. */
export function fakeSocket(open = true) {
  const frameListeners = new Set<(frame: LiveFrame) => void>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<() => void>();
  const sent: LiveFrame[] = [];
  let isOpen = open;
  const on = <T>(set: Set<T>, listener: T) => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
  const transport: LiveTransport = {
    send(frame) {
      if (!isOpen) return false;
      sent.push(frame);
      return true;
    },
    isOpen: () => isOpen,
    onFrame: (listener) => on(frameListeners, listener),
    onOpen: (listener) => on(openListeners, listener),
    onClose: (listener) => on(closeListeners, listener),
  };
  return {
    transport,
    sent,
    push(frame: LiveFrame) {
      for (const listener of frameListeners) listener(frame);
    },
    open() {
      isOpen = true;
      for (const listener of openListeners) listener();
    },
    close() {
      isOpen = false;
      for (const listener of closeListeners) listener();
    },
  };
}

/** An engine on this page, against a fake server, keeping nothing on disk. */
export function startTestEngine(options: TestEngineOptions = {}): { engine: Engine; server: FakeJmap } {
  const server = options.server ?? new FakeJmap();
  // The fake server, like Aird, refuses POSTs without the XSRF token the cookie holds.
  if (typeof document !== 'undefined' && !/(?:^|; )_xsrf=/.test(document.cookie)) document.cookie = '_xsrf=test-xsrf; path=/';
  const engine = startEngine({
    user: options.user ?? 'ana',
    memoryOnly: true,
    fetch: server.fetch,
    ...(options.transport ? { transport: options.transport } : {}),
    env: {
      fetch: server.fetch,
      base: 'http://aird.test',
      locks: options.locks ?? null,
      channel: options.channel ?? null,
      pollMs: 0,
      ...(options.sources ? { sources: options.sources } : {}),
    },
  });
  return { engine, server };
}

export interface TestTabOptions extends TestEngineOptions {
  readonly server: FakeJmap;
  readonly user: string;
  /** Shared by the tabs of one test (fakeLocks()). */
  readonly locks: LockManager;
  /** Shared by the tabs of one test (fakeChannels()). */
  readonly channel: (name: string) => BroadcastChannel;
}

/**
 * One tab of a person: an engine with its own core, sharing the cache
 * (IndexedDB, per user), Web Locks and BroadcastChannel with the test's other
 * tabs. Stop each when done.
 */
export function startTestTab(options: TestTabOptions): Engine {
  if (typeof document !== 'undefined' && !/(?:^|; )_xsrf=/.test(document.cookie)) document.cookie = '_xsrf=test-xsrf; path=/';
  return Engine.create({
    user: options.user,
    fetch: options.server.fetch,
    ...(options.transport ? { transport: options.transport } : {}),
    env: {
      fetch: options.server.fetch,
      base: 'http://aird.test',
      locks: options.locks,
      channel: options.channel,
      pollMs: 0,
      ...(options.sources ? { sources: options.sources } : {}),
    },
  });
}
