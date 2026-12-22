// End-to-end call media (lib/calls/e2ee.ts): the key rule both platforms follow,
// links with the call key, the key ring LiveKit is given (a fake LiveKit), epoch
// changes during a call, and the refusals the call screen explains.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { configureE2EE } from '@lib/e2ee/config';
import { callKeyOf } from '@lib/e2ee/spaces/derive';
import type { CallKeySource, CallSpace, GuestKey } from './e2ee';
import {
  CallE2EEError,
  EXPECT_MS,
  HEAL_MS,
  KEYRING_SIZE,
  RETIRE_MS,
  WATCH_MS,
  WORKER_READY_MS,
  callFragment,
  canJoinCall,
  expectsE2EE,
  forgetGuestKeys,
  guestKeyFor,
  keyIndexFor,
  keyText,
  mediaEncryptionSupported,
  openCallE2EE,
  parseCallFragment,
  rememberGuestKey,
  setCallKeyLoader,
  workerUrl,
} from './e2ee';
import { callE2EEHooks, callE2EEHooksFor } from './hooks';

// ---- a fake LiveKit ---------------------------------------------------------------------

interface Emitted {
  readonly event: string;
  readonly info: { key: { text: string }; keyIndex: number };
  readonly current: boolean;
}

function fakeLiveKit(supported = true) {
  const emitted: Emitted[] = [];
  class BaseKeyProvider {
    readonly options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = { ratchetSalt: 'LKFrameEncryptionKey', keySize: 128, ...options };
    }
    emit(event: string, info: Emitted['info'], current: boolean): boolean {
      emitted.push({ event, info, current });
      return true;
    }
  }
  return {
    emitted,
    module: {
      BaseKeyProvider,
      KeyProviderEvent: { SetKey: 'setKey' },
      RoomEvent: { EncryptionError: 'encryptionError' },
      isE2EESupported: () => supported,
      createKeyMaterialFromString: (text: string) => Promise.resolve({ text } as unknown as CryptoKey),
      version: '2.23.0',
    },
  };
}

class FakeWorker extends EventTarget {
  terminated = false;
  answer(): void {
    this.dispatchEvent(new MessageEvent('message', { data: { kind: 'initAck', data: { enabled: false } } }));
  }
  terminate(): void {
    this.terminated = true;
  }
}

type Listener = (error: unknown, participant?: { identity?: string; isLocal?: boolean }) => void;

function fakeRoom(worker: FakeWorker) {
  const listeners = new Map<string, Listener>();
  return {
    listeners,
    setE2EEEnabled: vi.fn(() => {
      worker.answer();
      return Promise.resolve();
    }),
    on: (event: string, listener: Listener) => listeners.set(event, listener),
    off: (event: string) => listeners.delete(event),
  };
}

// ---- fake keys: epoch e's call key is 32 bytes of e ---------------------------------------

function keyOf(epoch: number): Uint8Array {
  return new Uint8Array(32).fill(epoch);
}

function fakeKeys(start = 3) {
  const state = { epoch: start, calls: [] as Array<[string, number | undefined]>, stale: 0, spaces: [] as string[] };
  const handle: CallSpace = {
    stale: () => {
      state.stale += 1;
    },
    callKey: (room, epoch) => {
      state.calls.push([room, epoch]);
      return Promise.resolve(keyOf(epoch ?? state.epoch));
    },
    get epoch() {
      return state.epoch;
    },
  };
  const source: CallKeySource = {
    space: (id) => {
      state.spaces.push(id);
      return handle;
    },
  };
  return { state, loader: () => Promise.resolve(source) };
}

const noKeys = () => Promise.resolve(null);

function open(overrides: Partial<Parameters<typeof openCallE2EE>[0]> = {}) {
  const lk = fakeLiveKit();
  const worker = new FakeWorker();
  const keys = fakeKeys();
  const trouble = vi.fn();
  const opened = openCallE2EE({
    room: 'aird-call-k1',
    space: 'chat:c1',
    livekit: lk.module,
    keys: keys.loader,
    worker: () => worker as unknown as Worker,
    onTrouble: trouble,
    ...overrides,
  });
  return { lk, worker, keys, trouble, opened };
}

beforeEach(() => {
  forgetGuestKeys();
});

afterEach(() => {
  setCallKeyLoader(null);
  vi.useRealTimers();
});

describe('the key rule (e2ee-format §10)', () => {
  it('gives LiveKit b64u of the call key, as a string, at index epoch % 16', () => {
    expect(KEYRING_SIZE).toBe(16);
    expect(keyText(keyOf(7))).toBe(b64u(keyOf(7)));
    expect(keyText(keyOf(7))).toHaveLength(43);
    expect([1, 15, 16, 17, 33].map(keyIndexFor)).toEqual([1, 15, 0, 1, 1]);
    expect(() => keyIndexFor(0)).toThrow(RangeError);
    expect(() => keyText(new Uint8Array(16))).toThrow(RangeError);
  });

  it('matches the known answer Android checks against', async () => {
    // K_e = 00 01 … 1f, space meet:m1, epoch 3, room aird-meet-m1 (docs/build-notes/e2ee-built-H.md).
    const epochKey = Uint8Array.from({ length: 32 }, (_, i) => i);
    const text = keyText(await callKeyOf(epochKey, 'meet:m1', 3, 'aird-meet-m1'));
    expect(text).toBe('BmYjxMMox224v54GSHurv9ifrZcVwxQIB83crGvGU0M');
    // What LiveKit makes of the string on both platforms: PBKDF2-SHA-256, 100 000 rounds, its default salt.
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(text), { name: 'PBKDF2' }, false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: new TextEncoder().encode('LKFrameEncryptionKey'), hash: 'SHA-256', iterations: 100_000 },
      material,
      128,
    );
    expect(Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, '0')).join('')).toBe('7433ff813f15a83fc2018427beaf285d');
    expect(keyIndexFor(3)).toBe(3);
  });
});

describe('links with the call key', () => {
  const key = keyOf(9);

  it('round-trip through the fragment', () => {
    const fragment = callFragment(key, 9);
    expect(fragment).toBe(`ck=${b64u(key)}&ce=9`);
    expect(parseCallFragment(`#${fragment}`)).toEqual({ key: b64u(key), epoch: 9 });
    expect(parseCallFragment(`#x=1&${fragment}`)).toEqual({ key: b64u(key), epoch: 9 });
  });

  it('refuse anything that is not exactly a call key and an epoch', () => {
    const text = b64u(key);
    for (const bad of ['', '#', '#ce=9', `#ck=${text}`, `#ck=${text}&ce=0`, `#ck=${text}&ce=-1`, `#ck=${text}&ce=1.5`, `#ck=${text.slice(1)}&ce=9`, `#ck=${text}=&ce=9`, `#ck=${text}A&ce=9`, '#ck=%%%&ce=9']) {
      expect(parseCallFragment(bad), bad).toBeNull();
    }
    expect(parseCallFragment(null)).toBeNull();
    expect(parseCallFragment(undefined)).toBeNull();
  });

  it('are kept for the tab by space', () => {
    const guest: GuestKey = { key: b64u(key), epoch: 9 };
    rememberGuestKey('meet:m1', guest);
    expect(guestKeyFor('meet:m1')).toEqual(guest);
    expect(guestKeyFor('meet:m2')).toBeNull();
  });
});

describe('whether this device can join', () => {
  it('needs a browser that can transform media frames', async () => {
    expect(mediaEncryptionSupported({})).toBe(false);
    expect(mediaEncryptionSupported({ RTCRtpScriptTransform: class {} })).toBe(true);
    expect(mediaEncryptionSupported({ RTCRtpSender: { prototype: { createEncodedStreams: () => null } } })).toBe(true);
    // happy-dom has neither.
    setCallKeyLoader(fakeKeys().loader);
    expect(await canJoinCall('chat:c1')).toBe('unsupported');
  });

  it('needs this device’s keys or a link’s call key', async () => {
    vi.stubGlobal('RTCRtpScriptTransform', class {});
    try {
      setCallKeyLoader(noKeys);
      expect(await canJoinCall('meet:m1')).toBe('no_key');
      expect(await callE2EEHooks.canJoin('meet:m1')).toBe('no_key');
      rememberGuestKey('meet:m1', { key: b64u(keyOf(2)), epoch: 2 });
      expect(await canJoinCall('meet:m1')).toBe('');
      const keys = fakeKeys();
      setCallKeyLoader(keys.loader);
      expect(await canJoinCall('chat:c1')).toBe('');
      expect(keys.state.spaces).toEqual(['chat:c1']);
      // Keys, but none for this space (not granted yet): no.
      const ungranted: CallKeySource = {
        space: () => ({ stale: () => undefined, callKey: () => Promise.reject(new Error('no grant')), epoch: 0 }),
      };
      setCallKeyLoader(() => Promise.resolve(ungranted));
      expect(await canJoinCall('chat:c2')).toBe('no_key');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a call with this device’s keys', () => {
  it('sets the newest epoch’s key as the one to send with, with LiveKit’s shared-key options', async () => {
    const { lk, worker, keys, opened } = open();
    const call = await opened;
    expect(keys.state.spaces).toEqual(['chat:c1']);
    expect(keys.state.stale).toBe(1);
    expect(keys.state.calls).toEqual([
      ['aird-call-k1', undefined],
      ['aird-call-k1', 3],
    ]);
    expect(call.guest).toBe(false);
    expect(call.epoch()).toBe(3);
    expect(call.keyIndex()).toBe(3);
    expect(lk.emitted).toEqual([{ event: 'setKey', info: { key: { text: b64u(keyOf(3)) }, keyIndex: 3 }, current: true }]);
    const provider = call.roomOptions.encryption.keyProvider as {
      options: Record<string, unknown>;
      getKeys(): unknown[];
      getLatestManuallySetKeyIndex(): number;
    };
    expect(provider.options).toMatchObject({ sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1, keyringSize: 16, ratchetSalt: 'LKFrameEncryptionKey' });
    // What LiveKit posts to its worker on start and after every reconnect.
    expect(provider.getKeys()).toEqual([{ key: { text: b64u(keyOf(3)) }, keyIndex: 3 }]);
    expect(provider.getLatestManuallySetKeyIndex()).toBe(3);
    expect(call.roomOptions.encryption.worker).toBe(worker);
    call.close();
  });

  it('turns encryption on before connecting and waits for the worker', async () => {
    const { worker, opened } = open();
    const call = await opened;
    const room = fakeRoom(worker);
    await call.start(room);
    expect(room.setE2EEEnabled).toHaveBeenCalledWith(true);
    expect(room.listeners.has('encryptionError')).toBe(true);
    vi.useFakeTimers();
    call.close();
    expect(room.listeners.has('encryptionError')).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(worker.terminated).toBe(true);
  });

  it('fails to start when the worker never answers', async () => {
    vi.useFakeTimers();
    const { worker, opened } = open();
    const call = await opened;
    const room = { ...fakeRoom(worker), setE2EEEnabled: vi.fn(() => Promise.resolve()) };
    const started = call.start(room).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(WORKER_READY_MS + 10);
    expect(await started).toMatchObject({ name: 'CallE2EEError', problem: 'worker' });
    call.close();
  });

  it('moves to a newer epoch, then makes the old key useless after a while', async () => {
    vi.useFakeTimers();
    const { lk, worker, keys, opened } = open();
    const call = await opened;
    await call.start(fakeRoom(worker));
    keys.state.epoch = 4;
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(call.epoch()).toBe(4);
    expect(lk.emitted.at(-1)).toEqual({ event: 'setKey', info: { key: { text: b64u(keyOf(4)) }, keyIndex: 4 }, current: true });
    const provider = call.roomOptions.encryption.keyProvider as { getKeys(): Array<{ keyIndex: number }>; getLatestManuallySetKeyIndex(): number };
    expect(provider.getKeys().map((info) => info.keyIndex)).toEqual([3, 4]);
    expect(provider.getLatestManuallySetKeyIndex()).toBe(4);
    // Frames still on their way under epoch 3 open for RETIRE_MS, then its slot holds a random key.
    await vi.advanceTimersByTimeAsync(RETIRE_MS + 10);
    const retired = lk.emitted.at(-1);
    expect(retired?.info.keyIndex).toBe(3);
    expect(retired?.current).toBe(false);
    expect(retired?.info.key.text).not.toBe(b64u(keyOf(3)));
    expect(provider.getLatestManuallySetKeyIndex()).toBe(4);
    call.close();
  });

  it('wraps the index around the ring of 16', async () => {
    const { lk, keys, opened } = open();
    keys.state.epoch = 15;
    const call = await opened;
    keys.state.epoch = 16;
    await call.check();
    expect(call.keyIndex()).toBe(0);
    expect(lk.emitted.map((item) => item.info.keyIndex)).toEqual([15, 0]);
    call.close();
  });

  it('looks again (at most every HEAL_MS) when someone’s frames don’t open, and tells the screen', async () => {
    vi.useFakeTimers();
    const { worker, keys, trouble, opened } = open();
    const call = await opened;
    const room = fakeRoom(worker);
    await call.start(room);
    const report = room.listeners.get('encryptionError');
    const looks = () => keys.state.stale;
    const before = looks();
    report?.(new Error('MissingKey'), { identity: 'bo:1', isLocal: false });
    report?.(new Error('MissingKey'), { identity: 'bo:1', isLocal: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(looks()).toBe(before + 1);
    expect(trouble).toHaveBeenCalledWith({ identity: 'bo:1', kind: 'decrypt' });
    await vi.advanceTimersByTimeAsync(HEAL_MS + 1);
    report?.(new Error('InvalidKey'), { identity: 'bo:1', isLocal: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(looks()).toBe(before + 2);
    report?.(new Error('x'), { identity: 'me:1', isLocal: true });
    expect(trouble).toHaveBeenLastCalledWith({ identity: '', kind: 'local' });
    trouble.mockClear();
    report?.(new Error('x'));
    expect(trouble).not.toHaveBeenCalled();
    call.close();
  });

  it('never goes back to an older epoch', async () => {
    const { lk, keys, opened } = open();
    const call = await opened;
    keys.state.epoch = 2;
    await call.check();
    expect(call.epoch()).toBe(3);
    expect(lk.emitted).toHaveLength(1);
    call.close();
  });
});

describe('a call with a link’s call key', () => {
  const link: GuestKey = { key: b64u(keyOf(5)), epoch: 5 };

  it('uses the key from the link when this device has no keys', async () => {
    rememberGuestKey('meet:m1', link);
    const { lk, opened } = open({ space: 'meet:m1', room: 'aird-meet-m1', keys: noKeys, serverEpoch: 5 });
    const call = await opened;
    expect(call.guest).toBe(true);
    expect(call.keyIndex()).toBe(5);
    expect(lk.emitted).toEqual([{ event: 'setKey', info: { key: { text: link.key }, keyIndex: 5 }, current: true }]);
    await call.check(); // nothing to look at
    call.close();
  });

  it('refuses a link from before the newest epoch', async () => {
    rememberGuestKey('meet:m1', link);
    const { opened } = open({ space: 'meet:m1', keys: noKeys, serverEpoch: 6 });
    await expect(opened).rejects.toMatchObject({ name: 'CallE2EEError', problem: 'stale_link' });
  });

  it('prefers this device’s keys over a link', async () => {
    rememberGuestKey('meet:m1', link);
    const { opened } = open({ space: 'meet:m1' });
    expect((await opened).guest).toBe(false);
  });
});

describe('refusals', () => {
  it('no key at all', async () => {
    const { opened } = open({ keys: noKeys });
    const error: unknown = await opened.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CallE2EEError);
    expect(error).toMatchObject({ problem: 'no_key' });
  });

  it('keys that fail count as none', async () => {
    const failing: CallKeySource = {
      space: () => ({ stale: () => undefined, callKey: () => Promise.reject(new Error('not a member')), epoch: 0 }),
    };
    const { opened } = open({ keys: () => Promise.resolve(failing) });
    await expect(opened).rejects.toMatchObject({ problem: 'no_key' });
  });

  it('a browser LiveKit says can’t encrypt', async () => {
    const lk = fakeLiveKit(false);
    const { opened } = open({ livekit: lk.module });
    await expect(opened).rejects.toMatchObject({ problem: 'unsupported' });
  });

  it('through the hooks the call engine gets', async () => {
    setCallKeyLoader(noKeys);
    const lk = fakeLiveKit();
    await expect(callE2EEHooks.open({ room: 'aird-call-k1', space: 'chat:c1', livekit: lk.module })).rejects.toMatchObject({ problem: 'no_key' });
  });
});

describe('the downgrade check (a plain answer for a space this device knows is end-to-end)', () => {
  const on = { flagOn: true } as const;
  /** A space handle whose state this device knows (`e2e`), and what a fresh look would say (`next`). */
  function known(e2e: boolean, next: boolean | 'fail' | 'hang' = e2e) {
    const status = { value: { e2e } };
    const refresh = vi.fn(() => {
      if (next === 'fail') return Promise.reject(new Error('offline'));
      if (next === 'hang') return new Promise<void>(() => undefined);
      status.value = { e2e: next };
      return Promise.resolve();
    });
    const handle: CallSpace = { stale: () => undefined, callKey: () => Promise.resolve(keyOf(1)), epoch: 1, status, refresh };
    setCallKeyLoader(() => Promise.resolve({ space: () => handle }));
    return refresh;
  }

  it('trusts what this device already knows: end-to-end never goes back', async () => {
    const refresh = known(true);
    expect(await expectsE2EE('chat:c1', on)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('looks again when it knew nothing yet', async () => {
    for (const [next, expected] of [
      [true, true],
      [false, false],
      ['fail', false],
    ] as const) {
      known(false, next);
      expect(await expectsE2EE('chat:c1', on), String(next)).toBe(expected);
    }
  });

  it('doesn’t wait long for a look', async () => {
    vi.useFakeTimers();
    known(false, 'hang');
    const answer = expectsE2EE('chat:c1', on);
    await vi.advanceTimersByTimeAsync(EXPECT_MS + 10);
    expect(await answer).toBe(false);
  });

  it('counts a link’s call key, and nothing without keys', async () => {
    setCallKeyLoader(noKeys);
    expect(await expectsE2EE('meet:m1', on)).toBe(false);
    rememberGuestKey('meet:m1', { key: b64u(keyOf(2)), epoch: 2 });
    expect(await expectsE2EE('meet:m1', { flagOn: false })).toBe(true);
  });

  it('is false at once with the flag off, through the hooks', async () => {
    const refresh = known(true);
    try {
      configureE2EE({ flags: null });
      expect(await callE2EEHooks.expects('chat:c1')).toBe(false);
      configureE2EE({ flags: { e2ee: false } });
      expect(await callE2EEHooks.expects('chat:c1')).toBe(false);
      configureE2EE({ flags: { e2ee: true } });
      expect(await callE2EEHooks.expects('chat:c1')).toBe(true);
      expect(refresh).not.toHaveBeenCalled();
      // An app that knows the flag itself (lib/e2ee not configured yet).
      configureE2EE({ flags: null });
      expect(await callE2EEHooks.expects('chat:c1', { flagOn: true })).toBe(true);
      expect(await callE2EEHooksFor(() => true).expects('chat:c1')).toBe(true);
      expect(await callE2EEHooksFor(() => false).expects('chat:c1')).toBe(false);
      expect(await expectsE2EE('chat:c1', { flagOn: false })).toBe(false);
    } finally {
      configureE2EE({ flags: null });
    }
  });
});

it('loads the worker vendored beside the LiveKit bundle, by version', () => {
  expect(workerUrl('2.23.0')).toBe('/static/js/vendor/livekit-client.e2ee.worker.js?v=2.23.0');
  expect(workerUrl(undefined)).toBe('/static/js/vendor/livekit-client.e2ee.worker.js?v=livekit');
});
