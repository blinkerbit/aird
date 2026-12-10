// Sending files straight from one browser to another. The server only passes
// the two sides' connection details to each other over /p2p/signal
// (aird/next/share/p2p.py); the files go over a WebRTC data channel.
//
// The messages are the old /p2p page's (pages/p2p-page.js), so an old page and
// a new one still meet: create_room / join_room / offer / answer /
// ice_candidate over the socket; on the channel "fileTransfer", file_list,
// request_file {id}, start {id,name,size,mime}, 16 KiB binary chunks, end.
//
// Used by the guest page (public/share) and the signed-in /p2p screen
// (apps/share), which keeps one session while you move around the app.
//
//   const p2p = new P2PSession({ room });       // room: from ?room=, to receive
//   p2p.start();
//   p2p.addFiles(files); p2p.create(true);       // send; p2p.roomId has the code
//   p2p.join(code); p2p.request(id);             // receive
import { batch, signal } from '@preact/signals';
import type { MessageKey } from '@contracts/ui';
import type { Socket, SocketOptions } from '@engine/guest';
import { openSocket } from '@engine/guest';

/** Bytes per data-channel message (the old page's size; every browser takes it). */
export const CHUNK = 16_384;
/** Stop sending while this much waits in the channel's buffer… */
const HIGH_WATER = CHUNK * 64;
/** …and go on below this. */
const LOW_WATER = CHUNK * 16;
/** Bytes read from a file at a time. */
const READ_BLOCK = 1024 * 1024;
/** Received bytes kept as loose chunks before they are folded into a Blob (which the browser may keep on disk). */
const FOLD_BYTES = 32 * 1024 * 1024;
/** How often progress is shown (ms). */
const PROGRESS_MS = 150;
const LOG_MAX = 200;
export const SIGNAL_PATH = '/p2p/signal';
const CHANNEL = 'fileTransfer';

/**
 * Public STUN servers, offered together (browsers try them at once), so nobody
 * has to pick one. No TURN: two networks that block direct connections can't
 * transfer, which the page explains.
 */
export const ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.framasoft.org:3478' },
];

export type Role = 'send' | 'receive';
/**
 * connecting: reaching the server; idle: no room yet; waiting: in a room,
 * waiting for the other side; linking: the browsers are connecting; linked:
 * ready to transfer; failed: stopped, see problem.
 */
export type Phase = 'connecting' | 'idle' | 'waiting' | 'linking' | 'linked' | 'failed';
export type ProblemCode = 'room_not_found' | 'requires_login' | 'room_full' | 'disabled' | 'link_failed' | 'server' | 'unsupported';

export interface Problem {
  readonly code: ProblemCode;
  /** The server's words, when it sent some. */
  readonly message: string;
}

export interface Person {
  readonly peerId: string;
  readonly username: string;
  readonly guest: boolean;
}

export interface OutFile {
  readonly id: string;
  readonly file: File;
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly state: 'ready' | 'queued' | 'sending' | 'sent';
}

export interface InFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly state: 'offered' | 'requested' | 'receiving' | 'done';
  /** A blob: URL to save it from, once received. */
  readonly url: string | null;
}

export interface Transfer {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly done: number;
  /** Bytes per second so far. */
  readonly speed: number;
}

export interface Summary {
  readonly name: string;
  readonly size: number;
}

export interface LogLine {
  readonly at: number;
  readonly key: MessageKey;
  readonly params?: Readonly<Record<string, string>>;
  readonly tone: 'info' | 'ok' | 'error';
}

type Frame = Readonly<Record<string, unknown>>;
export type Opener = (path: string, options: SocketOptions<Frame>) => Socket<Frame>;

export interface SessionOptions {
  /** A room to join as soon as the server knows us (?room= on the page). */
  readonly room?: string | null;
  /** Tests hand in their own socket and peer connection. */
  readonly open?: Opener;
  readonly makePeer?: (config: RTCConfiguration) => RTCPeerConnection;
  readonly now?: () => number;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
/** A file id: the old page's are strings, but take numbers too. */
const idOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
};

/** A room code from what was typed or pasted: the code itself, or a /p2p?room=… link. */
export function roomFromInput(text: string): string | null {
  const value = text.trim();
  if (!value) return null;
  const fromLink = /[?&]room=([^&#\s]+)/.exec(value)?.[1];
  let code = value;
  if (fromLink) {
    try {
      code = decodeURIComponent(fromLink);
    } catch {
      return null;
    }
  }
  return /^[\w-]{8,200}$/.test(code) ? code : null;
}

/** The link that opens the receive side of `room`. */
export function roomLink(room: string, origin = globalThis.location.origin): string {
  return `${origin}/p2p?room=${encodeURIComponent(room)}`;
}

/** What the room says it holds, as the old page put it (old receivers show it). */
export function summarize(files: readonly Pick<OutFile, 'name' | 'size' | 'type'>[]): { name: string; size: number; type: string } {
  const size = files.reduce((sum, file) => sum + file.size, 0);
  const one = files.length === 1 ? files[0] : undefined;
  return one ? { name: one.name, size, type: one.type } : { name: `${files.length} files`, size, type: 'multipart' };
}

/** The server's error message (it sends a code only for some) as a problem. */
export function problemFrom(message: string, code: string): ProblemCode {
  if (code === 'requires_login' || code === 'room_not_found' || code === 'room_full') return code;
  const text = message.toLowerCase();
  if (text.includes('disabled')) return 'disabled';
  if (text.includes('full')) return 'room_full';
  if (text.includes('not found')) return 'room_not_found';
  if (text.includes('login') || text.includes('sign in')) return 'requires_login';
  return 'server';
}

function fileId(): string {
  return globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 9);
}

interface Receiving {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly mime: string;
  readonly startedAt: number;
  parts: Blob[];
  chunks: ArrayBuffer[];
  loose: number;
  got: number;
}

export class P2PSession {
  readonly role = signal<Role>('send');
  readonly phase = signal<Phase>('connecting');
  readonly me = signal<Person | null>(null);
  readonly roomId = signal<string | null>(null);
  readonly guestsAllowed = signal(false);
  readonly peer = signal<Person | null>(null);
  readonly outgoing = signal<readonly OutFile[]>([]);
  readonly incoming = signal<readonly InFile[]>([]);
  /** What the sender said the room holds (before the file list arrives). */
  readonly summary = signal<Summary | null>(null);
  readonly transfer = signal<Transfer | null>(null);
  readonly problem = signal<Problem | null>(null);
  readonly log = signal<readonly LogLine[]>([]);

  private socket: Socket<Frame> | null = null;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private candidates: RTCIceCandidateInit[] = [];
  private pendingRoom: string | null;
  private requests: string[] = [];
  private pumping = false;
  private receiving: Receiving | null = null;
  private shownAt = 0;
  private closed = false;
  private readonly open: Opener;
  private readonly makePeer: (config: RTCConfiguration) => RTCPeerConnection;
  private readonly canLink: boolean;
  private readonly now: () => number;

  constructor(options: SessionOptions = {}) {
    this.pendingRoom = options.room ?? null;
    if (this.pendingRoom) this.role.value = 'receive';
    this.open = options.open ?? ((path, socketOptions) => openSocket<Frame, Frame>(path, socketOptions));
    this.makePeer = options.makePeer ?? ((config) => new RTCPeerConnection(config));
    this.canLink = options.makePeer !== undefined || typeof RTCPeerConnection !== 'undefined';
    this.now = options.now ?? Date.now;
  }

  /** Closing or reloading the tab would cut a transfer off: the browser asks first. */
  private readonly guard = (event: Event): void => {
    if (this.busy()) event.preventDefault();
  };

  /** Connect to the server (once). */
  start(): void {
    if (this.socket || this.closed) return;
    if (!this.canLink) {
      this.fail('unsupported', '');
      return;
    }
    globalThis.addEventListener?.('beforeunload', this.guard);
    const path = this.pendingRoom ? `${SIGNAL_PATH}?room=${encodeURIComponent(this.pendingRoom)}` : SIGNAL_PATH;
    this.socket = this.open(path, {
      onMessage: (frame) => this.onSignal(frame),
      onClose: (info) => {
        if (this.closed) return;
        if (!info.retrying) {
          // The server says why in an error frame first; keep that.
          if (!this.problem.value) this.fail('server', info.reason);
          else this.phase.value = 'failed';
          return;
        }
        // Back soon: the browsers' own link carries on; the room is rejoined on reconnect.
        if (this.phase.value !== 'linked') this.phase.value = 'connecting';
        this.note('public-share.p2p.log.reconnecting', 'error');
      },
    });
  }

  /** Stop everything (the page is going away, or the person is done). */
  close(): void {
    if (this.closed) return;
    this.send({ type: 'leave_room' });
    this.closed = true;
    globalThis.removeEventListener?.('beforeunload', this.guard);
    this.closePeer();
    this.socket?.close();
    this.socket = null;
    for (const file of this.incoming.value) if (file.url) URL.revokeObjectURL(file.url);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // ---------------------------------------------------------------- what people do

  addFiles(files: readonly File[]): void {
    const key = (file: File) => `${file.name}:${file.size}:${file.lastModified}`;
    const known = new Set(this.outgoing.value.map((item) => key(item.file)));
    const added: OutFile[] = [];
    for (const file of files) {
      if (known.has(key(file))) continue;
      known.add(key(file));
      added.push({ id: fileId(), file, name: file.name, size: file.size, type: file.type, state: 'ready' });
    }
    if (!added.length) return;
    this.outgoing.value = [...this.outgoing.value, ...added];
    this.filesChanged();
  }

  removeFile(id: string): void {
    this.outgoing.value = this.outgoing.value.filter((item) => item.id !== id || item.state === 'sending');
    this.filesChanged();
  }

  /** Make a room for the chosen files; `guests`: people without an account may receive. False when it couldn't ask yet. */
  create(guests: boolean): boolean {
    if (!this.outgoing.value.length || !this.me.value) return false;
    this.role.value = 'send';
    this.problem.value = null;
    return this.send({ type: 'create_room', file_info: summarize(this.outgoing.value), allow_anonymous: guests });
  }

  /** Join a room to receive; false when the code isn't one. */
  join(input: string): boolean {
    const room = roomFromInput(input);
    if (!room) return false;
    batch(() => {
      this.role.value = 'receive';
      this.problem.value = null;
      if (this.me.value) this.phase.value = 'connecting';
    });
    this.pendingRoom = room;
    if (this.me.value) this.send({ type: 'join_room', room_id: room });
    return true;
  }

  request(id: string): void {
    const item = this.incoming.value.find((file) => file.id === id);
    if (!item || item.state !== 'offered' || this.channel?.readyState !== 'open') return;
    this.channel.send(JSON.stringify({ type: 'request_file', id }));
    this.setIncoming(id, { state: 'requested' });
  }

  requestAll(): void {
    for (const file of this.incoming.value) if (file.state === 'offered') this.request(file.id);
  }

  /** Both sides drop the browsers' link and make a new one (also stops a transfer). */
  reconnect(): void {
    this.send({ type: 'restart_connection' });
    this.note('public-share.p2p.log.restarting', 'info');
    this.closePeer();
    this.afterLinkLost();
    if (this.role.value === 'send' && this.peer.value) void this.offer();
  }

  /** Leave the room and start over (the files chosen to send stay). */
  leave(): void {
    this.send({ type: 'leave_room' });
    this.closePeer();
    this.pendingRoom = null;
    this.resetRoom();
  }

  /** Whether leaving the page now would cut something off. */
  busy(): boolean {
    return this.transfer.value !== null || (this.roomId.value !== null && (this.peer.value !== null || this.role.value === 'send'));
  }

  // ---------------------------------------------------------------------- signals

  private send(frame: Frame): boolean {
    return this.socket?.send(frame) ?? false;
  }

  private onSignal(frame: Frame): void {
    switch (str(frame['type'])) {
      case 'connected':
        this.onConnected(frame);
        break;
      case 'room_created':
        batch(() => {
          this.roomId.value = str(frame['room_id']);
          this.guestsAllowed.value = frame['allow_anonymous'] === true;
          this.phase.value = 'waiting';
        });
        this.note('public-share.p2p.log.roomMade', 'ok');
        break;
      case 'room_joined':
        this.onJoined(frame);
        break;
      case 'peer_joined':
        this.onPeerJoined(frame);
        break;
      case 'peer_left':
        this.onPeerLeft();
        break;
      case 'offer':
        void this.answer(frame['sdp'] as RTCSessionDescriptionInit | undefined);
        break;
      case 'answer':
        void this.accept(frame['sdp'] as RTCSessionDescriptionInit | undefined);
        break;
      case 'ice_candidate':
        void this.addCandidate(frame['candidate'] as RTCIceCandidateInit | null | undefined);
        break;
      case 'file_info_updated':
        this.summary.value = toSummary(frame['file_info']);
        break;
      case 'restart_connection':
        this.note('public-share.p2p.log.restarting', 'info');
        this.closePeer();
        this.afterLinkLost();
        if (this.role.value === 'send') void this.offer();
        break;
      case 'error':
        this.onError(str(frame['message']), str(frame['code']));
        break;
      default:
        break;
    }
  }

  private onConnected(frame: Frame): void {
    this.me.value = { peerId: str(frame['peer_id']), username: str(frame['username']), guest: frame['is_anonymous'] === true };
    this.note('public-share.p2p.log.connected', 'ok');
    // A room we were in before the connection dropped, or the one the page was opened for.
    const room = this.roomId.value ?? this.pendingRoom;
    if (room) this.send({ type: 'join_room', room_id: room });
    else if (this.phase.value === 'connecting') this.phase.value = 'idle';
  }

  private onJoined(frame: Frame): void {
    const others = num(frame['peer_count']) - 1;
    const linked = this.channel?.readyState === 'open';
    batch(() => {
      this.roomId.value = str(frame['room_id']);
      this.guestsAllowed.value = frame['allow_anonymous'] === true;
      if (this.role.value === 'receive') this.summary.value = toSummary(frame['file_info']);
      if (!linked) this.phase.value = others > 0 ? 'linking' : 'waiting';
    });
    this.pendingRoom = null;
    this.note('public-share.p2p.log.joined', 'ok');
    // The sender came back to a room the receiver is still in: it starts the link.
    if (this.role.value === 'send' && others > 0 && !linked) void this.offer();
  }

  private onPeerJoined(frame: Frame): void {
    this.peer.value = { peerId: str(frame['peer_id']), username: str(frame['username']), guest: frame['is_anonymous'] === true };
    this.note('public-share.p2p.log.peerJoined', 'ok', { name: this.peer.value.username });
    if (this.channel?.readyState === 'open') return; // only their connection to the server dropped
    if (this.role.value === 'send') void this.offer();
    else this.phase.value = 'linking';
  }

  private onPeerLeft(): void {
    this.peer.value = null;
    this.note('public-share.p2p.log.peerLeft', 'info');
    if (this.channel?.readyState === 'open') return; // they may only have lost the server; the link carries on
    this.closePeer();
    this.afterLinkLost();
  }

  private onError(message: string, code: string): void {
    const problem = problemFrom(message, code);
    this.note('public-share.p2p.log.error', 'error', { message });
    if (problem === 'server' && this.roomId.value) return; // a passing hiccup in a working room
    if (problem === 'room_not_found' && this.roomId.value) this.resetRoom(); // it ended while we were away
    this.fail(problem, message);
  }

  private fail(code: ProblemCode, message: string): void {
    const recoverable = code === 'room_full' || code === 'room_not_found' || code === 'requires_login';
    batch(() => {
      this.problem.value = { code, message };
      this.pendingRoom = null;
      this.phase.value = recoverable && this.me.value ? 'idle' : 'failed';
    });
  }

  private resetRoom(): void {
    batch(() => {
      this.roomId.value = null;
      this.peer.value = null;
      this.summary.value = null;
      this.transfer.value = null;
      this.problem.value = null;
      this.incoming.value = this.incoming.value.filter((file) => file.state === 'done');
      this.outgoing.value = this.outgoing.value.map((item) => (item.state === 'ready' ? item : { ...item, state: 'ready' }));
      this.phase.value = this.me.value ? 'idle' : 'connecting';
    });
    this.requests = [];
  }

  // --------------------------------------------------------------------- the link

  private newPeer(): RTCPeerConnection {
    this.closePeer();
    const pc = this.makePeer({ iceServers: [...ICE_SERVERS] });
    this.pc = pc;
    this.candidates = [];
    pc.onicecandidate = (event) => {
      if (event.candidate) this.send({ type: 'ice_candidate', candidate: event.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'failed') {
        this.note('public-share.p2p.log.linkFailed', 'error');
        batch(() => {
          this.problem.value = { code: 'link_failed', message: '' };
          if (this.channel?.readyState !== 'open') this.phase.value = 'waiting';
        });
      } else if (pc.connectionState === 'connected' && this.problem.value?.code === 'link_failed') {
        this.problem.value = null;
      }
    };
    this.phase.value = 'linking';
    return pc;
  }

  private async offer(): Promise<void> {
    const pc = this.newPeer();
    this.useChannel(pc.createDataChannel(CHANNEL, { ordered: true }));
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.pc === pc) this.send({ type: 'offer', sdp: pc.localDescription?.toJSON() ?? offer });
    } catch (error) {
      this.note('public-share.p2p.log.error', 'error', { message: String(error) });
    }
  }

  private async answer(sdp: RTCSessionDescriptionInit | undefined): Promise<void> {
    if (!sdp) return;
    const pc = this.newPeer();
    pc.ondatachannel = (event) => this.useChannel(event.channel);
    try {
      await pc.setRemoteDescription(sdp);
      await this.flushCandidates(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.pc === pc) this.send({ type: 'answer', sdp: pc.localDescription?.toJSON() ?? answer });
    } catch (error) {
      this.note('public-share.p2p.log.error', 'error', { message: String(error) });
    }
  }

  private async accept(sdp: RTCSessionDescriptionInit | undefined): Promise<void> {
    const pc = this.pc;
    if (!pc || !sdp || pc.signalingState !== 'have-local-offer') return;
    try {
      await pc.setRemoteDescription(sdp);
      await this.flushCandidates(pc);
    } catch (error) {
      this.note('public-share.p2p.log.error', 'error', { message: String(error) });
    }
  }

  private async addCandidate(candidate: RTCIceCandidateInit | null | undefined): Promise<void> {
    if (!candidate) return;
    const pc = this.pc;
    if (!pc?.remoteDescription) {
      this.candidates.push(candidate);
      return;
    }
    await pc.addIceCandidate(candidate).catch(() => undefined);
  }

  private async flushCandidates(pc: RTCPeerConnection): Promise<void> {
    const waiting = this.candidates;
    this.candidates = [];
    for (const candidate of waiting) await pc.addIceCandidate(candidate).catch(() => undefined);
  }

  private useChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onopen = () => {
      if (this.channel !== channel) return;
      batch(() => {
        this.phase.value = 'linked';
        if (this.problem.value?.code === 'link_failed') this.problem.value = null;
      });
      this.note('public-share.p2p.log.linked', 'ok');
      if (this.role.value === 'send') this.sendList();
    };
    channel.onclose = () => {
      if (this.channel !== channel) return;
      this.channel = null;
      this.note('public-share.p2p.log.channelClosed', 'info');
      this.afterLinkLost();
    };
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (this.channel !== channel) return;
      if (typeof event.data === 'string') this.onChannelText(event.data);
      else if (event.data instanceof ArrayBuffer) this.onChunk(event.data);
    };
  }

  /** The browsers' link is gone: unfinished transfers go back to the start. */
  private afterLinkLost(): void {
    this.receiving = null;
    this.requests = [];
    batch(() => {
      this.transfer.value = null;
      this.incoming.value = this.incoming.value.map((file) => (file.state === 'done' || file.state === 'offered' ? file : { ...file, state: 'offered' }));
      this.outgoing.value = this.outgoing.value.map((file) => (file.state === 'sent' || file.state === 'ready' ? file : { ...file, state: 'ready' }));
      if (this.roomId.value && !this.closed) this.phase.value = this.peer.value || this.role.value === 'receive' ? 'linking' : 'waiting';
    });
  }

  private closePeer(): void {
    const channel = this.channel;
    this.channel = null;
    if (channel) {
      channel.onopen = null;
      channel.onclose = null;
      channel.onmessage = null;
      channel.close();
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      pc.close();
    }
    this.receiving = null;
  }

  // -------------------------------------------------------------------- transfers

  private filesChanged(): void {
    if (!this.roomId.value || this.role.value !== 'send') return;
    this.send({ type: 'file_info', file_info: summarize(this.outgoing.value) });
    this.sendList();
  }

  private sendList(): void {
    if (this.channel?.readyState !== 'open') return;
    const files = this.outgoing.value.map((item) => ({ id: item.id, name: item.name, size: item.size, type: item.type }));
    this.channel.send(JSON.stringify({ type: 'file_list', files }));
  }

  private onChannelText(text: string): void {
    let message: Frame;
    try {
      message = JSON.parse(text) as Frame;
    } catch {
      return;
    }
    const type = str(message['type']);
    if (this.role.value === 'send') {
      if (type !== 'request_file') return;
      const id = idOf(message['id']);
      if (!this.outgoing.value.some((item) => item.id === id)) {
        this.note('public-share.p2p.log.removedFile', 'error');
        return;
      }
      this.requests.push(id);
      this.setOutgoing(id, { state: 'queued' });
      void this.pump();
      return;
    }
    if (type === 'file_list') this.onList(message['files']);
    else if (type === 'start') this.onStart(message);
    else if (type === 'end') this.onEnd();
  }

  private onList(files: unknown): void {
    if (!Array.isArray(files)) return;
    const before = new Map(this.incoming.value.map((file) => [file.id, file]));
    const offered: InFile[] = [];
    for (const raw of files as unknown[]) {
      if (typeof raw !== 'object' || raw === null) continue;
      const item = raw as Frame;
      const id = idOf(item['id']);
      if (!id) continue;
      offered.push(before.get(id) ?? { id, name: str(item['name']) || id, size: num(item['size']), type: str(item['type']), state: 'offered', url: null });
    }
    // Files received earlier stay, even if the sender took them off the list.
    const kept = this.incoming.value.filter((file) => file.state === 'done' && !offered.some((one) => one.id === file.id));
    this.incoming.value = [...offered, ...kept];
  }

  private onStart(message: Frame): void {
    const id = idOf(message['id']);
    const name = str(message['name']) || id;
    const size = num(message['size']);
    const mime = str(message['mime']);
    this.receiving = { id, name, size, mime, startedAt: this.now(), parts: [], chunks: [], loose: 0, got: 0 };
    if (this.incoming.value.some((file) => file.id === id)) this.setIncoming(id, { state: 'receiving' });
    else this.incoming.value = [...this.incoming.value, { id, name, size, type: mime, state: 'receiving', url: null }];
    this.showProgress(true);
  }

  private onChunk(data: ArrayBuffer): void {
    const now = this.receiving;
    if (!now) return;
    now.chunks.push(data);
    now.loose += data.byteLength;
    now.got += data.byteLength;
    if (now.loose >= FOLD_BYTES) {
      now.parts.push(new Blob(now.chunks));
      now.chunks = [];
      now.loose = 0;
    }
    this.showProgress(false);
  }

  private onEnd(): void {
    const done = this.receiving;
    if (!done) return;
    this.receiving = null;
    const blob = new Blob([...done.parts, ...done.chunks], { type: done.mime || 'application/octet-stream' });
    batch(() => {
      this.setIncoming(done.id, { state: 'done', url: URL.createObjectURL(blob), size: blob.size });
      this.transfer.value = null;
    });
    this.note('public-share.p2p.log.received', 'ok', { name: done.name });
  }

  private showProgress(force: boolean): void {
    const at = this.now();
    if (!force && at - this.shownAt < PROGRESS_MS) return;
    this.shownAt = at;
    const now = this.receiving;
    if (!now) return;
    const seconds = Math.max((at - now.startedAt) / 1000, 0.001);
    this.transfer.value = { id: now.id, name: now.name, size: now.size, done: now.got, speed: now.got / seconds };
  }

  /** Send the requested files one after another. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.requests.length) {
        const id = this.requests.shift() ?? '';
        const item = this.outgoing.value.find((file) => file.id === id);
        if (item) await this.sendFile(item);
      }
    } catch (error) {
      this.note('public-share.p2p.log.error', 'error', { message: String(error) });
    } finally {
      this.pumping = false;
      this.transfer.value = null;
    }
  }

  private async sendFile(item: OutFile): Promise<void> {
    const channel = this.channel;
    if (channel?.readyState !== 'open') return;
    this.setOutgoing(item.id, { state: 'sending' });
    channel.send(JSON.stringify({ type: 'start', id: item.id, name: item.name, size: item.size, mime: item.type }));
    const startedAt = this.now();
    let sent = 0;
    let shown = 0;
    while (sent < item.size) {
      const block = await item.file.slice(sent, Math.min(sent + READ_BLOCK, item.size)).arrayBuffer();
      for (let offset = 0; offset < block.byteLength; offset += CHUNK) {
        await drained(channel);
        if (channel.readyState !== 'open' || this.channel !== channel) return;
        const piece = block.slice(offset, Math.min(offset + CHUNK, block.byteLength));
        channel.send(piece);
        sent += piece.byteLength;
        const at = this.now();
        if (at - shown >= PROGRESS_MS || sent >= item.size) {
          shown = at;
          const seconds = Math.max((at - startedAt) / 1000, 0.001);
          this.transfer.value = { id: item.id, name: item.name, size: item.size, done: sent, speed: sent / seconds };
        }
      }
    }
    channel.send(JSON.stringify({ type: 'end' }));
    this.setOutgoing(item.id, { state: 'sent' });
    this.note('public-share.p2p.log.sent', 'ok', { name: item.name });
  }

  private setOutgoing(id: string, patch: Partial<OutFile>): void {
    this.outgoing.value = this.outgoing.value.map((item) => (item.id === id ? { ...item, ...patch } : item));
  }

  private setIncoming(id: string, patch: Partial<InFile>): void {
    this.incoming.value = this.incoming.value.map((item) => (item.id === id ? { ...item, ...patch } : item));
  }

  private note(key: MessageKey, tone: LogLine['tone'], params?: Readonly<Record<string, string>>): void {
    const line: LogLine = params ? { at: this.now(), key, params, tone } : { at: this.now(), key, tone };
    this.log.value = [...this.log.value.slice(-(LOG_MAX - 1)), line];
  }
}

function toSummary(info: unknown): Summary | null {
  if (typeof info !== 'object' || info === null) return null;
  const raw = info as Frame;
  const name = str(raw['name']);
  return name ? { name, size: num(raw['size']) } : null;
}

/** Wait until the channel's send buffer has room. */
function drained(channel: RTCDataChannel): Promise<void> {
  if (channel.bufferedAmount <= HIGH_WATER) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      channel.removeEventListener('bufferedamountlow', finish);
      clearInterval(timer);
      resolve();
    };
    channel.addEventListener('bufferedamountlow', finish);
    // Some browsers skip the event when the channel closes; look now and then.
    const timer = setInterval(() => {
      if (channel.readyState !== 'open' || channel.bufferedAmount <= LOW_WATER) finish();
    }, 50);
  });
}
