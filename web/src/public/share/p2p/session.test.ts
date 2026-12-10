// The P2P engine end to end over a fake signalling server and fake WebRTC
// peers: rooms, guests, the old page's channel messages, file transfer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakePeer, FakeSignal } from './fakes';
import { CHUNK, P2PSession, problemFrom, roomFromInput, roomLink, summarize } from './session';

let made: Blob[] = [];
const sessions: P2PSession[] = [];

function session(signal: FakeSignal, room: string | null = null): P2PSession {
  const one = new P2PSession({ room, open: signal.open, makePeer: FakePeer.make });
  sessions.push(one);
  one.start();
  return one;
}

function file(name: string, size: number, type = 'application/octet-stream'): File {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += 1) bytes[at] = at % 251;
  return new File([bytes], name, { type });
}

/** A sender with files in a room and a receiver linked to it. */
async function linked(signal: FakeSignal, files: File[], guests = true): Promise<{ sender: P2PSession; receiver: P2PSession }> {
  const sender = session(signal);
  await vi.waitFor(() => expect(sender.phase.value).toBe('idle'));
  sender.addFiles(files);
  expect(sender.create(guests)).toBe(true);
  await vi.waitFor(() => expect(sender.roomId.value).toBeTruthy());
  const receiver = session(signal, sender.roomId.value);
  await vi.waitFor(() => expect(receiver.phase.value).toBe('linked'));
  await vi.waitFor(() => expect(receiver.incoming.value).toHaveLength(files.length));
  return { sender, receiver };
}

beforeEach(() => {
  FakePeer.all.length = 0;
  made = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
    made.push(blob as Blob);
    return `blob:test/${made.length}`;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const one of sessions.splice(0)) one.close();
});

describe('P2P helpers', () => {
  it('reads a room code from a code or a pasted link', () => {
    expect(roomFromInput('  abcDEF_123-xyz ')).toBe('abcDEF_123-xyz');
    expect(roomFromInput('https://example.net/p2p?room=abcdefgh12')).toBe('abcdefgh12');
    expect(roomFromInput('/p2p?x=1&room=abc%2Ddefgh')).toBe('abc-defgh');
    expect(roomFromInput('short')).toBeNull();
    expect(roomFromInput('not a code!')).toBeNull();
    expect(roomFromInput('')).toBeNull();
    expect(roomLink('abc', 'https://x.test')).toBe('https://x.test/p2p?room=abc');
  });

  it('describes the files as the old page did', () => {
    expect(summarize([{ name: 'a.txt', size: 3, type: 'text/plain' }])).toEqual({ name: 'a.txt', size: 3, type: 'text/plain' });
    expect(summarize([{ name: 'a', size: 3, type: '' }, { name: 'b', size: 4, type: '' }])).toEqual({ name: '2 files', size: 7, type: 'multipart' });
  });

  it('maps the server words to problems', () => {
    expect(problemFrom('Room is full', '')).toBe('room_full');
    expect(problemFrom('Room not found', '')).toBe('room_not_found');
    expect(problemFrom('whatever', 'requires_login')).toBe('requires_login');
    expect(problemFrom('P2P Transfer is currently disabled by administrator', '')).toBe('disabled');
    expect(problemFrom('Message too large', '')).toBe('server');
  });
});

describe('P2PSession', () => {
  it('sends requested files in 16 KiB pieces, whole and in order', async () => {
    const signal = new FakeSignal();
    const big = file('big.bin', CHUNK * 3 + 100);
    const { sender, receiver } = await linked(signal, [file('a.txt', 5, 'text/plain'), big]);
    expect(receiver.incoming.value.map((one) => [one.name, one.size, one.state])).toEqual([
      ['a.txt', 5, 'offered'],
      ['big.bin', CHUNK * 3 + 100, 'offered'],
    ]);
    expect(receiver.summary.value).toEqual({ name: '2 files', size: CHUNK * 3 + 105 });
    expect(sender.peer.value?.username).toBe('user1');

    receiver.requestAll();
    await vi.waitFor(() => expect(receiver.incoming.value.every((one) => one.state === 'done')).toBe(true));
    expect(sender.outgoing.value.map((one) => one.state)).toEqual(['sent', 'sent']);
    expect(made).toHaveLength(2);
    expect(new Uint8Array(await made[1]!.arrayBuffer())).toEqual(new Uint8Array(await big.arrayBuffer()));
    expect(made[0]!.type).toBe('text/plain');
    expect(receiver.incoming.value[1]?.url).toBe('blob:test/2');
    expect(receiver.transfer.value).toBeNull();
    expect(receiver.log.value.some((line) => line.key === 'public-share.p2p.log.received')).toBe(true);
  });

  it('sends a file added after the link was made', async () => {
    const signal = new FakeSignal();
    const { sender, receiver } = await linked(signal, [file('one.txt', 3)]);
    sender.addFiles([file('two.txt', 4)]);
    await vi.waitFor(() => expect(receiver.incoming.value.map((one) => one.name)).toEqual(['one.txt', 'two.txt']));
    await vi.waitFor(() => expect(receiver.summary.value?.name).toBe('2 files'));
    // The same file twice is one file.
    sender.addFiles([sender.outgoing.value[0]!.file]);
    expect(sender.outgoing.value).toHaveLength(2);
  });

  it('lets a guest in only when the sender allowed guests', async () => {
    const signal = new FakeSignal((n) => n === 0);
    const sender = session(signal);
    await vi.waitFor(() => expect(sender.me.value).not.toBeNull());
    sender.addFiles([file('a', 1)]);
    sender.create(false);
    await vi.waitFor(() => expect(sender.roomId.value).toBeTruthy());
    const guest = session(signal, sender.roomId.value);
    await vi.waitFor(() => expect(guest.problem.value?.code).toBe('requires_login'));
    expect(guest.phase.value).toBe('failed');
    expect(sender.peer.value).toBeNull();
  });

  it('a guest receives from a room open to guests', async () => {
    const signal = new FakeSignal((n) => n === 0);
    const { sender, receiver } = await linked(signal, [file('a', 1)], true);
    expect(receiver.me.value?.guest).toBe(true);
    expect(sender.peer.value?.guest).toBe(true);
    expect(sender.guestsAllowed.value).toBe(true);
  });

  it('says so when someone is already receiving', async () => {
    const signal = new FakeSignal();
    const { sender } = await linked(signal, [file('a', 1)]);
    const third = session(signal);
    await vi.waitFor(() => expect(third.phase.value).toBe('idle'));
    expect(third.join(roomLink(sender.roomId.value ?? ''))).toBe(true);
    await vi.waitFor(() => expect(third.problem.value?.code).toBe('room_full'));
    expect(third.phase.value).toBe('idle');
    expect(third.join('nonsense!')).toBe(false);
  });

  it('a link that ended is room_not_found', async () => {
    const signal = new FakeSignal();
    const receiver = session(signal);
    await vi.waitFor(() => expect(receiver.phase.value).toBe('idle'));
    receiver.join('roomthatisgone');
    await vi.waitFor(() => expect(receiver.problem.value?.code).toBe('room_not_found'));
    expect(receiver.roomId.value).toBeNull();
  });

  it('goes back to waiting when the receiver leaves, and keeps what was chosen', async () => {
    const signal = new FakeSignal();
    const { sender, receiver } = await linked(signal, [file('a', 1)]);
    receiver.leave();
    await vi.waitFor(() => expect(sender.peer.value).toBeNull());
    await vi.waitFor(() => expect(sender.phase.value).toBe('waiting'));
    expect(sender.busy()).toBe(true);
    expect(receiver.roomId.value).toBeNull();
    expect(receiver.phase.value).toBe('idle');
    sender.leave();
    expect(sender.roomId.value).toBeNull();
    expect(sender.outgoing.value).toHaveLength(1);
    expect(sender.busy()).toBe(false);
  });

  it('reconnect makes a new link both ways', async () => {
    const signal = new FakeSignal();
    const { sender, receiver } = await linked(signal, [file('a', 2)]);
    const peersBefore = FakePeer.all.length;
    receiver.reconnect();
    await vi.waitFor(() => expect(FakePeer.all.length).toBeGreaterThan(peersBefore));
    await vi.waitFor(() => expect(receiver.phase.value).toBe('linked'));
    await vi.waitFor(() => expect(sender.phase.value).toBe('linked'));
    receiver.request(receiver.incoming.value[0]!.id);
    await vi.waitFor(() => expect(receiver.incoming.value[0]?.state).toBe('done'));
  });

  it('fails plainly when the server goes away for good', async () => {
    const signal = new FakeSignal();
    const one = session(signal);
    await vi.waitFor(() => expect(one.phase.value).toBe('idle'));
    signal.drop(0);
    expect(one.phase.value).toBe('failed');
    expect(one.problem.value?.code).toBe('server');
  });

  it('asks before the tab closes while files wait to go', async () => {
    const signal = new FakeSignal();
    const sender = session(signal);
    await vi.waitFor(() => expect(sender.phase.value).toBe('idle'));
    const leaving = () => {
      const event = new Event('beforeunload', { cancelable: true });
      globalThis.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leaving()).toBe(false);
    sender.addFiles([file('a', 1)]);
    sender.create(false);
    await vi.waitFor(() => expect(sender.roomId.value).toBeTruthy());
    expect(leaving()).toBe(true);
    sender.close();
    expect(leaving()).toBe(false);
  });

  it('without WebRTC it says the browser cannot', () => {
    const original = globalThis.RTCPeerConnection;
    vi.stubGlobal('RTCPeerConnection', undefined);
    try {
      const one = new P2PSession({ open: new FakeSignal().open });
      one.start();
      expect(one.problem.value?.code).toBe('unsupported');
    } finally {
      vi.stubGlobal('RTCPeerConnection', original);
    }
  });
});
