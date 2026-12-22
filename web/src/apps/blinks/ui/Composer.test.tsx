// The composer checks what the server would refuse before sending: empty or
// long text, a photo's size and type, a video's type and length, an
// audience with nobody in it; it sends the right audience and says what a
// refusal means.
import { act, fireEvent, render, screen } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError } from '@engine';
import type { AudienceInfo } from '../source/wire';
import { Composer } from './Composer';

const api = vi.hoisted(() => ({ audience: vi.fn(), postText: vi.fn(), postMedia: vi.fn() }));
vi.mock('../data/api', () => ({ blinksApi: api }));

const MB = 1024 * 1024;
const INFO: AudienceInfo = {
  audience: { mode: 'chats', people: [], tag: null, hide: [] },
  chats: [
    { username: 'ben', name: 'Ben', avatarUrl: '/api/avatar/ben' },
    { username: 'cleo', name: 'Cleo', avatarUrl: '/api/avatar/cleo' },
  ],
  tags: [{ id: 5, name: 'Family', count: 3 }],
};
const poster = new Blob(['jpeg'], { type: 'image/jpeg' });

function fileOf(name: string, type: string, size?: number): File {
  const file = new File(['x'], name, { type });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

async function show(info: AudienceInfo = INFO, probe = vi.fn().mockResolvedValue({ seconds: 12, width: 720, height: 1280, poster })) {
  api.audience.mockResolvedValue(info);
  const onDone = vi.fn();
  render(<Composer onDone={onDone} probe={probe} />);
  await act(async () => {
    await Promise.resolve();
  });
  return { onDone, probe };
}

const post = async () => {
  fireEvent.click(screen.getByRole('button', { name: /Post blink/ }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
const alert = () => screen.queryByRole('alert')?.textContent ?? null;

async function pick(kind: 'image' | 'video', file: File) {
  const input = document.querySelector<HTMLInputElement>(kind === 'image' ? 'input[accept="image/*"]' : 'input[accept^="video/"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('blink composer', () => {
  beforeEach(() => {
    api.postText.mockResolvedValue({ id: 'B1', kind: 'text' });
    api.postMedia.mockResolvedValue({ id: 'B2', kind: 'photo' });
  });

  it('checks a text blink, then posts it with its colour, font and audience', async () => {
    const { onDone } = await show();
    expect(screen.getByText('Blinks are visible to the people you choose for 24 hours. People can still take screenshots.')).toBeTruthy();
    await post();
    expect(alert()).toBe('Write something first.');
    const box = screen.getByRole('textbox', { name: 'Text of the blink' });
    fireEvent.input(box, { target: { value: 'x'.repeat(301) } });
    expect(screen.getByText('301 of 300 characters')).toBeTruthy();
    await post();
    expect(alert()).toBe("That's too long: up to 300 characters.");
    expect(api.postText).not.toHaveBeenCalled();
    fireEvent.input(box, { target: { value: 'Good morning' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Background 3' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Serif' }));
    expect(screen.getByRole('radio', { name: 'Background 3' }).getAttribute('aria-checked')).toBe('true');
    await post();
    expect(api.postText).toHaveBeenCalledWith({ text: 'Good morning', bg: 2, font: 1, audience: { mode: 'chats', people: [], tag: null, hide: [] } });
    expect(onDone).toHaveBeenCalledWith({ id: 'B1', kind: 'text' });
  });

  it('checks a photo’s size and type before sending it', async () => {
    await show();
    fireEvent.click(screen.getByRole('radio', { name: 'Photo' }));
    await post();
    expect(alert()).toBe('Choose a photo first.');
    await pick('image', fileOf('big.jpg', 'image/jpeg', 16 * MB));
    expect(alert()).toContain('That file is too large');
    await pick('image', fileOf('notes.txt', 'text/plain'));
    expect(alert()).toContain("can't be posted as a blink");
    await pick('image', fileOf('sun.jpg', 'image/jpeg', 2 * MB));
    expect(alert()).toBeNull();
    fireEvent.input(screen.getByRole('textbox', { name: 'Caption' }), { target: { value: 'c'.repeat(201) } });
    await post();
    expect(alert()).toBe('The caption is too long: up to 200 characters.');
    fireEvent.input(screen.getByRole('textbox', { name: 'Caption' }), { target: { value: ' Sunset ' } });
    await post();
    const [sent] = api.postMedia.mock.calls[0] as [{ kind: string; fileName: string; caption: string }];
    expect(sent).toMatchObject({ kind: 'photo', fileName: 'sun.jpg', caption: 'Sunset' });
  });

  it('checks a video’s type and length, and sends its poster and length', async () => {
    const probe = vi.fn();
    await show(INFO, probe);
    fireEvent.click(screen.getByRole('radio', { name: 'Video' }));
    await pick('video', fileOf('clip.mkv', 'video/x-matroska'));
    expect(alert()).toContain("can't be posted as a blink");
    expect(probe).not.toHaveBeenCalled();
    await pick('video', fileOf('huge.mp4', 'video/mp4', 61 * MB));
    expect(alert()).toContain('That file is too large');
    probe.mockResolvedValueOnce({ seconds: 75, width: 720, height: 1280, poster });
    await pick('video', fileOf('long.mp4', 'video/mp4'));
    expect(alert()).toBe('Videos can be up to 60 seconds.');
    probe.mockRejectedValueOnce(new Error('unreadable'));
    await pick('video', fileOf('odd.mov', 'video/quicktime'));
    expect(alert()).toBe("This video can't be played in your browser.");
    probe.mockResolvedValueOnce({ seconds: 12.4, width: 720, height: 1280, poster });
    await pick('video', fileOf('goal.mp4', 'video/mp4'));
    expect(alert()).toBeNull();
    expect(screen.getByText('0:12')).toBeTruthy();
    await post();
    const [sent] = api.postMedia.mock.calls[0] as [{ kind: string; poster: Blob; duration: number }];
    expect(sent).toMatchObject({ kind: 'video', duration: 12.4 });
    expect(sent.poster).toBe(poster);
  });

  it('starts from your last audience and needs someone in Only… and Hide from…', async () => {
    await show({ ...INFO, audience: { mode: 'only', people: ['cleo'], tag: null, hide: [] } });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Only…' }).checked).toBe(true);
    expect(screen.getByText('Cleo')).toBeTruthy();
    fireEvent.input(screen.getByRole('textbox', { name: 'Text of the blink' }), { target: { value: 'Hi' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Hide from…' }));
    await post();
    expect(alert()).toBe('Pick the people to hide it from.');
    fireEvent.click(screen.getByRole('radio', { name: /^People I chat with/ }));
    expect(screen.getByText('2 people')).toBeTruthy();
    await post();
    expect(api.postText).toHaveBeenLastCalledWith(expect.objectContaining({ audience: { mode: 'chats', people: [], tag: null, hide: [] } }));
  });

  it('sends a tag audience, and a blank Only… is refused', async () => {
    await show();
    fireEvent.input(screen.getByRole('textbox', { name: 'Text of the blink' }), { target: { value: 'Family news' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Only…' }));
    await post();
    expect(alert()).toBe('Pick at least one person, or a tag.');
    fireEvent.change(screen.getByRole('combobox', { name: 'Or everyone in a tag' }), { target: { value: '5' } });
    await post();
    expect(api.postText).toHaveBeenCalledWith(expect.objectContaining({ audience: { mode: 'only', people: [], tag: 5, hide: [] } }));
  });

  it('says what a refusal means', async () => {
    await show();
    fireEvent.input(screen.getByRole('textbox', { name: 'Text of the blink' }), { target: { value: 'Hi' } });
    api.postText.mockRejectedValueOnce(new EngineError({ code: 'too_large', status: 413, message: 'quota_exceeded' }));
    await post();
    expect(alert()).toBe('Not enough storage space for this blink.');
    api.postText.mockRejectedValueOnce(new EngineError({ code: 'rate_limited', status: 429, message: 'too_many' }));
    await post();
    expect(alert()).toBe('You have 50 blinks up already. Delete one first.');
  });
});
