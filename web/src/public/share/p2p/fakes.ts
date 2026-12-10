// Tests only: a fake /p2p/signal server (as aird/next/share/p2p.py answers)
// and fake WebRTC peers whose data channels pass messages to each other, so
// two P2PSessions can send files in a test.
import type { SocketOptions } from '@engine/guest';
import type { Opener } from './session';

type Frame = Readonly<Record<string, unknown>>;

/** What the server passes on to the other person as it is. */
const RELAYED = new Set(['offer', 'answer', 'ice_candidate', 'restart_connection']);

interface Client {
  readonly id: string;
  readonly username: string;
  readonly guest: boolean;
  readonly options: SocketOptions<Frame>;
  room: string | null;
  closed: boolean;
}

interface Room {
  readonly guests: boolean;
  info: unknown;
  readonly peers: Client[];
}

export class FakeSignal {
  readonly rooms = new Map<string, Room>();
  readonly clients: Client[] = [];
  /** Every frame a client sent, in order. */
  readonly sent: { readonly from: string; readonly frame: Frame }[] = [];
  #next = 0;

  /** `signedIn(n)`: whether the n-th connection (from 0) is someone signed in. */
  constructor(private readonly signedIn: (n: number) => boolean = () => true) {}

  readonly open: Opener = (path, options) => {
    const url = new URL(path, 'http://aird.test');
    const n = this.#next++;
    const guest = !this.signedIn(n);
    const client: Client = { id: `peer${n}`, username: guest ? `Guest_${n}` : `user${n}`, guest, options, room: null, closed: false };
    this.clients.push(client);
    const asked = url.searchParams.get('room');
    queueMicrotask(() => {
      const room = asked ? this.rooms.get(asked) : undefined;
      if (guest && asked && !room) return this.refuse(client, 'Share room not found.', 'room_not_found');
      if (guest && room && !room.guests) return this.refuse(client, 'This share link requires an Aird login.', 'requires_login');
      options.onOpen?.();
      this.to(client, { type: 'connected', peer_id: client.id, username: client.username, is_anonymous: guest, pending_room: guest ? asked : null });
    });
    return {
      send: (frame: Frame) => {
        if (client.closed) return false;
        this.sent.push({ from: client.id, frame });
        queueMicrotask(() => this.handle(client, frame));
        return true;
      },
      sendBinary: () => false,
      get state() {
        return client.closed ? ('closed' as const) : ('open' as const);
      },
      close: () => {
        this.leave(client);
        client.closed = true;
      },
    };
  };

  /** The connection drops (the server restarted, the network blinked). */
  drop(index: number): void {
    const client = this.clients[index];
    if (!client || client.closed) return;
    this.leave(client);
    client.closed = true;
    client.options.onClose?.({ code: 1006, reason: '', retrying: false });
  }

  private refuse(client: Client, message: string, code: string): void {
    this.to(client, { type: 'error', message, code });
    client.closed = true;
    client.options.onClose?.({ code: 1008, reason: message, retrying: false });
  }

  private to(client: Client, frame: Frame): void {
    if (!client.closed) client.options.onMessage?.(frame);
  }

  private others(client: Client): Client[] {
    const room = client.room ? this.rooms.get(client.room) : undefined;
    return room ? room.peers.filter((peer) => peer !== client) : [];
  }

  private leave(client: Client): void {
    const room = client.room ? this.rooms.get(client.room) : undefined;
    client.room = null;
    if (!room) return;
    const at = room.peers.indexOf(client);
    if (at >= 0) room.peers.splice(at, 1);
    for (const peer of room.peers) this.to(peer, { type: 'peer_left', peer_id: client.id, username: client.username });
  }

  private handle(client: Client, frame: Frame): void {
    if (client.closed) return;
    const type = frame['type'];
    if (type === 'create_room') {
      this.leave(client);
      const id = `room${this.rooms.size}abcdefghij`;
      this.rooms.set(id, { guests: frame['allow_anonymous'] === true, info: frame['file_info'], peers: [client] });
      client.room = id;
      this.to(client, { type: 'room_created', room_id: id, file_info: frame['file_info'], allow_anonymous: frame['allow_anonymous'] === true });
    } else if (type === 'join_room') {
      this.join(client, typeof frame['room_id'] === 'string' ? frame['room_id'] : '');
    } else if (type === 'leave_room') {
      this.leave(client);
    } else if (typeof type === 'string' && RELAYED.has(type)) {
      for (const peer of this.others(client)) this.to(peer, { ...frame, from_peer: client.id, username: client.username });
    } else if (type === 'file_info') {
      this.fileInfo(client, frame['file_info']);
    }
  }

  private fileInfo(client: Client, info: unknown): void {
    const room = client.room ? this.rooms.get(client.room) : undefined;
    if (room) room.info = info;
    for (const peer of this.others(client)) this.to(peer, { type: 'file_info_updated', file_info: info });
  }

  private join(client: Client, id: string): void {
    const room = this.rooms.get(id);
    if (!room) return this.to(client, { type: 'error', message: 'Room not found' });
    if (client.guest && !room.guests) return this.to(client, { type: 'error', message: 'This share link requires an Aird login.', code: 'requires_login' });
    if (!room.peers.includes(client)) {
      if (room.peers.length >= 2) return this.to(client, { type: 'error', message: 'Room is full' });
      this.leave(client);
      room.peers.push(client);
    }
    client.room = id;
    this.to(client, { type: 'room_joined', room_id: id, file_info: room.info, peer_count: room.peers.length, allow_anonymous: room.guests });
    for (const peer of this.others(client)) this.to(peer, { type: 'peer_joined', peer_id: client.id, username: client.username, is_anonymous: client.guest });
  }
}

type Listener = () => void;

export class FakeChannel {
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: Listener | null = null;
  onclose: Listener | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  partner: FakeChannel | null = null;
  /** Bytes sent as binary messages. */
  binaryBytes = 0;

  constructor(readonly label: string) {}

  addEventListener(): void {}
  removeEventListener(): void {}

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 'open') throw new Error('channel not open');
    const copy = typeof data === 'string' ? data : data.slice(0);
    if (typeof data !== 'string') this.binaryBytes += data.byteLength;
    const partner = this.partner;
    queueMicrotask(() => {
      if (partner?.readyState === 'open') partner.onmessage?.({ data: copy });
    });
  }

  open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    queueMicrotask(() => this.onclose?.());
    this.partner?.close();
  }
}

/** Stands in for RTCPeerConnection: an offer names its peer, and the answer links their channels. */
export class FakePeer {
  static readonly all: FakePeer[] = [];
  readonly index: number;
  localDescription: (RTCSessionDescriptionInit & { toJSON(): RTCSessionDescriptionInit }) | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  onicecandidate: unknown = null;
  onconnectionstatechange: unknown = null;
  ondatachannel: ((event: { channel: FakeChannel }) => void) | null = null;
  channel: FakeChannel | null = null;
  closed = false;

  constructor() {
    this.index = FakePeer.all.length;
    FakePeer.all.push(this);
  }

  static readonly make = (): RTCPeerConnection => new FakePeer() as unknown as RTCPeerConnection;

  createDataChannel(label: string): FakeChannel {
    this.channel = new FakeChannel(label);
    return this.channel;
  }

  createOffer(): Promise<RTCSessionDescriptionInit> {
    return Promise.resolve({ type: 'offer', sdp: `offer:${this.index}` });
  }

  createAnswer(): Promise<RTCSessionDescriptionInit> {
    return Promise.resolve({ type: 'answer', sdp: `answer:${this.index}` });
  }

  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = { ...description, toJSON: () => ({ type: description.type, sdp: description.sdp ?? '' }) };
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    return Promise.resolve();
  }

  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    if (description.type !== 'answer') {
      this.signalingState = 'have-remote-offer';
      return Promise.resolve();
    }
    this.signalingState = 'stable';
    const other = FakePeer.all[Number((description.sdp ?? '').split(':')[1])];
    const mine = this.channel;
    if (!other || !mine || other.closed || this.closed) return Promise.resolve();
    const theirs = new FakeChannel(mine.label);
    mine.partner = theirs;
    theirs.partner = mine;
    other.channel = theirs;
    queueMicrotask(() => {
      other.ondatachannel?.({ channel: theirs });
      this.connectionState = 'connected';
      other.connectionState = 'connected';
      mine.open();
      theirs.open();
    });
    return Promise.resolve();
  }

  addIceCandidate(): Promise<void> {
    return Promise.resolve();
  }

  close(): void {
    this.closed = true;
    this.channel?.close();
  }
}
