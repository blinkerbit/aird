import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRecorder } from './VoiceRecorder';

type Listener = (event: { data?: Blob }) => void;

/** What the fake recorder hands over on stop, and the last one made. */
const fake: { chunks: Blob[]; last: FakeRecorder | null } = { chunks: [], last: null };

/** Enough of MediaRecorder for the recorder: start, stop, and the data it hands over on stop. */
class FakeRecorder {
  static readonly isTypeSupported = (type: string) => type === 'audio/webm;codecs=opus';
  readonly mimeType: string;
  state: 'inactive' | 'recording' = 'inactive';
  private readonly listeners = new Map<string, Listener[]>();

  constructor(_stream: unknown, options?: { mimeType?: string }) {
    this.mimeType = options?.mimeType ?? '';
    fake.last = this;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  start(): void {
    this.state = 'recording';
  }

  stop(): void {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    for (const data of fake.chunks) this.emit('dataavailable', { data });
    this.emit('stop', {});
  }

  private emit(type: string, event: { data?: Blob }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const track = { stop: vi.fn() };
const getUserMedia = vi.fn();

function setMediaDevices(value: unknown): void {
  Object.defineProperty(navigator, 'mediaDevices', { value, configurable: true });
}

beforeEach(() => {
  fake.chunks = [new Blob(['voice'], { type: 'audio/webm' })];
  getUserMedia.mockResolvedValue({ getTracks: () => [track] });
  setMediaDevices({ getUserMedia });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setMediaDevices(undefined);
});

function setup(onSend: (file: File) => Promise<void> = () => Promise.resolve()) {
  const send = vi.fn(onSend);
  const onCancel = vi.fn();
  const view = render(<VoiceRecorder onSend={send} onCancel={onCancel} />);
  return { send, onCancel, view };
}

async function recordAndStop(): Promise<void> {
  const stop = await screen.findByRole('button', { name: 'Stop' });
  await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(stop);
  await screen.findByRole('button', { name: 'Send' });
}

describe('VoiceRecorder', () => {
  it('records in the preferred format, previews, and sends voice_<timestamp>.webm', async () => {
    const { send, onCancel } = setup();
    const stop = await screen.findByRole('button', { name: 'Stop' });
    await waitFor(() => expect(document.activeElement).toBe(stop));
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(fake.last?.mimeType).toBe('audio/webm;codecs=opus');
    expect(screen.getByRole('timer').textContent).toContain('0:00');
    fireEvent.click(stop);
    const sendButton = await screen.findByRole('button', { name: 'Send' });
    expect(track.stop).toHaveBeenCalled();
    expect(screen.getByRole('slider', { name: 'Position in recording' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play recording' })).toBeTruthy();
    fireEvent.click(sendButton);
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
    const file = send.mock.calls[0]?.[0];
    expect(file?.name).toMatch(/^voice_\d+\.webm$/);
    expect(file?.type).toBe('audio/webm;codecs=opus');
  });

  it('plays the preview back', async () => {
    setup();
    await recordAndStop();
    fireEvent.click(screen.getByRole('button', { name: 'Play recording' }));
    expect(await screen.findByRole('button', { name: 'Pause playback' })).toBeTruthy();
  });

  it('goes back to the preview when the upload is stopped, and can send again', async () => {
    let attempt = 0;
    const { send, onCancel } = setup(() => {
      attempt += 1;
      return attempt === 1 ? Promise.reject(new DOMException('Stopped', 'AbortError')) : Promise.resolve();
    });
    await recordAndStop();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Upload stopped')).toBeTruthy();
    expect(onCancel).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-busy')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("shows why a send failed and keeps the recording", async () => {
    setup(() => Promise.reject(Object.assign(new Error('Server says no'), { status: 500 })));
    await recordAndStop();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Server says no');
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });

  it('discards the preview', async () => {
    const { onCancel } = setup();
    await recordAndStop();
    fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('cancels while recording and lets go of the microphone', async () => {
    const { onCancel, send } = setup();
    await screen.findByRole('button', { name: 'Stop' });
    await waitFor(() => expect(fake.last?.state).toBe('recording'));
    track.stop.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel recording' }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('explains a missing microphone permission, and tries again', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    const { onCancel } = setup();
    expect((await screen.findByRole('alert')).textContent).toBe('Microphone permission is required for voice messages.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel recording' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('says when the browser cannot record', async () => {
    setMediaDevices(undefined);
    const { onCancel } = setup();
    expect((await screen.findByRole('alert')).textContent).toBe('Voice recording is not supported in this browser.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('says when the recording came out empty', async () => {
    fake.chunks = [];
    setup();
    const stop = await screen.findByRole('button', { name: 'Stop' });
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(stop);
    expect((await screen.findByRole('alert')).textContent).toBe('Recording was empty.');
  });

  it('frees the preview when it goes away', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const { view } = setup();
    await recordAndStop();
    view.unmount();
    expect(revoke).toHaveBeenCalled();
  });
});
