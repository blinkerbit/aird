// The viewer: 5 s per photo or text then on to the next blink and person,
// arrows and taps to move, hold or Space to pause, swipe down to close, the
// first video muted, replies to the chat, and your own blink's viewers and
// Delete.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Blink, BlinkList } from '../source/wire';
import { STILL_MS, Viewer } from './Viewer';

const api = vi.hoisted(() => ({
  lists: new Map<string, BlinkList>(),
  listOf: vi.fn(),
  view: vi.fn(),
  viewers: vi.fn(),
  remove: vi.fn(),
  mute: vi.fn(),
}));
vi.mock('../data/api', () => ({
  blinksApi: {
    listOf: api.listOf,
    view: api.view,
    viewers: api.viewers,
    remove: api.remove,
    mute: api.mute,
  },
}));

const actions = vi.hoisted(() => ({
  runAction: vi.fn(),
  ensureAction: vi.fn(),
}));
vi.mock('@actions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAction: actions.ensureAction,
  runAction: actions.runAction,
}));
vi.mock('@kit/dialog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  confirmDialog: vi.fn(() => Promise.resolve(true)),
}));

const NOW = Date.parse('2026-12-19T12:00:00Z');

function text(id: string, by: string, extra: Partial<Blink> = {}): Blink {
  return {
    id,
    by,
    kind: 'text',
    createdAt: NOW - 3_600_000,
    expiresAt: NOW + 3_600_000,
    seen: false,
    text: `Text ${id}`,
    bg: 1,
    font: 0,
    ...extra,
  };
}

function person(username: string, blinks: Blink[], muted = false): BlinkList {
  return {
    person: {
      username,
      name: username[0]!.toUpperCase() + username.slice(1),
      avatarUrl: `/api/avatar/${username}`,
      muted,
    },
    blinks,
  };
}

function videoBlink(id: string): Blink {
  return {
    ...text(id, 'ben'),
    kind: 'video',
    text: undefined,
    mediaUrl: `/api/next/blinks/media/${id}`,
    thumbUrl: `/api/next/blinks/thumb/${id}`,
    durationMs: 12_000,
    mediaType: 'video/mp4',
    width: 720,
    height: 1280,
  };
}

const stage = () => screen.getByRole('group', { name: /blink \d+ of \d+/ });
// Preact runs effects on a timer of its own, and a load is a promise after that.
const flush = () =>
  act(async () => {
    for (let round = 0; round < 3; round += 1) await vi.advanceTimersByTimeAsync(0);
  });
const wait = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
};

async function show(people: string[], extra: { startId?: string } = {}) {
  const onClose = vi.fn();
  const onChange = vi.fn();
  render(<Viewer people={people} onClose={onClose} onChange={onChange} {...extra} />);
  await flush();
  return { onClose, onChange };
}

describe('blink viewer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    api.lists.clear();
    localStorage.clear();
    api.listOf.mockImplementation((username: string) => Promise.resolve(api.lists.get(username) ?? person(username, [])));
    api.view.mockResolvedValue({ seen: true, first: true });
    api.remove.mockResolvedValue({ deleted: true });
    api.mute.mockResolvedValue({ muted: true });
    actions.ensureAction.mockResolvedValue({ id: 'chat.blink-reply' });
    actions.runAction.mockResolvedValue(true);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts at the first unseen blink, plays 5 s each, then the next person, then closes', async () => {
    api.lists.set('ben', person('ben', [text('B1', 'ben', { seen: true }), text('B2', 'ben'), text('B3', 'ben')]));
    api.lists.set('cleo', person('cleo', [text('C1', 'cleo')]));
    const { onClose, onChange } = await show(['ben', 'cleo']);
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 2 of 3');
    expect(screen.getByText('Text B2')).toBeTruthy();
    expect(screen.getByText('1h')).toBeTruthy();
    expect(api.view).toHaveBeenCalledWith('B2');
    await wait(STILL_MS - 200);
    expect(screen.getByText('Text B2')).toBeTruthy();
    await wait(300);
    expect(screen.getByText('Text B3')).toBeTruthy();
    expect(api.view).toHaveBeenCalledWith('B3');
    await wait(STILL_MS + 100);
    expect(stage().getAttribute('aria-label')).toBe('Cleo: blink 1 of 1');
    expect(onChange).toHaveBeenCalled();
    await wait(STILL_MS + 100);
    expect(onClose).toHaveBeenCalledTimes(1);
    // Seen ones aren't told again.
    expect(api.view).not.toHaveBeenCalledWith('B1');
  });

  it('moves with the arrow keys and the side buttons, and back into the person before', async () => {
    api.lists.set('ben', person('ben', [text('B1', 'ben', { seen: true }), text('B2', 'ben', { seen: true })]));
    api.lists.set('cleo', person('cleo', [text('C1', 'cleo')]));
    await show(['ben', 'cleo']);
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 1 of 2');
    fireEvent.keyDown(stage(), { key: 'ArrowRight' });
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 2 of 2');
    fireEvent.keyDown(stage(), { key: 'ArrowRight' });
    await flush();
    expect(stage().getAttribute('aria-label')).toBe('Cleo: blink 1 of 1');
    // Back from Cleo's first lands on Ben's last.
    fireEvent.click(screen.getByRole('button', { name: 'Previous blink' }));
    await flush();
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 2 of 2');
    fireEvent.keyDown(stage(), { key: 'ArrowLeft' });
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 1 of 2');
    fireEvent.click(screen.getByRole('button', { name: 'Next blink' }));
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 2 of 2');
  });

  it('pauses with Space, the pause button and a held press', async () => {
    api.lists.set('ben', person('ben', [text('B1', 'ben'), text('B2', 'ben')]));
    await show(['ben']);
    fireEvent.keyDown(stage(), { key: ' ' });
    expect(screen.getByText('Paused')).toBeTruthy();
    await wait(STILL_MS * 2);
    expect(screen.getByText('Text B1')).toBeTruthy();
    fireEvent.keyDown(stage(), { key: ' ' });
    expect(screen.queryByText('Paused')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await wait(STILL_MS * 2);
    expect(screen.getByText('Text B1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    // Held: paused while the finger stays down; letting go doesn't move on.
    fireEvent.pointerDown(stage(), { clientX: 250, clientY: 100, button: 0 });
    await wait(400);
    expect(screen.getByText('Paused')).toBeTruthy();
    await wait(STILL_MS * 2);
    fireEvent.pointerUp(stage(), { clientX: 250, clientY: 100 });
    expect(screen.getByText('Text B1')).toBeTruthy();
    await wait(STILL_MS + 100);
    expect(screen.getByText('Text B2')).toBeTruthy();
  });

  it('taps: the left third goes back, the rest moves on; a swipe down closes', async () => {
    api.lists.set('ben', person('ben', [text('B1', 'ben', { seen: true }), text('B2', 'ben', { seen: true })]));
    const { onClose } = await show(['ben']);
    vi.spyOn(stage(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 600,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(stage(), { clientX: 250, clientY: 300, button: 0 });
    fireEvent.pointerUp(stage(), { clientX: 250, clientY: 300 });
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 2 of 2');
    fireEvent.pointerDown(stage(), { clientX: 40, clientY: 300, button: 0 });
    fireEvent.pointerUp(stage(), { clientX: 40, clientY: 300 });
    expect(stage().getAttribute('aria-label')).toBe('Ben: blink 1 of 2');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(stage(), { clientX: 150, clientY: 100, button: 0 });
    fireEvent.pointerUp(stage(), { clientX: 160, clientY: 320 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('starts the first video muted, with a button for sound', async () => {
    api.lists.set(
      'ben',
      person('ben', [
        {
          ...text('V1', 'ben'),
          kind: 'video',
          text: undefined,
          mediaUrl: '/api/next/blinks/media/V1',
          thumbUrl: '/api/next/blinks/thumb/V1',
          durationMs: 12_000,
          mediaType: 'video/mp4',
          width: 720,
          height: 1280,
        },
      ]),
    );
    await show(['ben']);
    const video = document.querySelector('video')!;
    expect(video.muted).toBe(true);
    expect(video.getAttribute('src')).toBe('/api/next/blinks/media/V1');
    fireEvent.click(screen.getByRole('button', { name: 'Turn sound on' }));
    expect(video.muted).toBe(false);
    expect(screen.getByRole('button', { name: 'Turn sound off' })).toBeTruthy();
  });

  it('remembers the sound choice for the next blink and the next time', async () => {
    api.lists.set('ben', person('ben', [videoBlink('V1'), videoBlink('V2')]));
    await show(['ben']);
    expect(document.querySelector('video')!.muted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Turn sound on' }));
    expect(document.querySelector('video')!.muted).toBe(false);
    fireEvent.keyDown(stage(), { key: 'ArrowRight' });
    await flush();
    expect(document.querySelector('video')!.getAttribute('src')).toBe('/api/next/blinks/media/V2');
    expect(document.querySelector('video')!.muted).toBe(false);
    cleanup();
    // A fresh viewer later: still on.
    await show(['ben']);
    expect(document.querySelector('video')!.muted).toBe(false);
    expect(screen.getByRole('button', { name: 'Turn sound off' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn sound off' }));
    cleanup();
    await show(['ben']);
    expect(document.querySelector('video')!.muted).toBe(true);
  });

  it('has a volume slider: sets the level, turns sound on, all the way down turns it off, and is remembered', async () => {
    api.lists.set('ben', person('ben', [videoBlink('V1')]));
    await show(['ben']);
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Volume' });
    expect(slider.value).toBe('0');
    fireEvent.input(slider, { target: { value: '0.4' } });
    expect(document.querySelector('video')!.muted).toBe(false);
    expect(document.querySelector('video')!.volume).toBeCloseTo(0.4);
    expect(slider.getAttribute('aria-valuetext')).toBe('40%');
    fireEvent.input(slider, { target: { value: '0' } });
    expect(document.querySelector('video')!.muted).toBe(true);
    // The speaker button brings back the last level.
    fireEvent.click(screen.getByRole('button', { name: 'Turn sound on' }));
    expect(document.querySelector('video')!.volume).toBeCloseTo(0.4);
    cleanup();
    await show(['ben']);
    expect(document.querySelector('video')!.volume).toBeCloseTo(0.4);
    expect(document.querySelector('video')!.muted).toBe(false);
  });

  it('has a slider to jump around a photo or text blink, holding still while you drag', async () => {
    api.lists.set('ben', person('ben', [text('B1', 'ben'), text('B2', 'ben')]));
    await show(['ben']);
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Position in this blink' });
    expect(slider.max).toBe(String(STILL_MS));
    await wait(2000);
    expect(Number(slider.value)).toBeGreaterThanOrEqual(1900);
    expect(slider.getAttribute('aria-valuetext')).toMatch(/^0:0[12] of 0:05$/);
    // Drag back to the start: it holds, then plays on from there.
    fireEvent.pointerDown(slider);
    fireEvent.input(slider, { target: { value: '500' } });
    await wait(STILL_MS * 2);
    expect(screen.getByText('Text B1')).toBeTruthy();
    expect(Number(slider.value)).toBe(500);
    fireEvent.pointerUp(slider);
    await wait(STILL_MS - 900);
    expect(screen.getByText('Text B1')).toBeTruthy();
    await wait(600);
    expect(screen.getByText('Text B2')).toBeTruthy();
  });

  it('seeks a video with the slider', async () => {
    api.lists.set(
      'ben',
      person('ben', [
        {
          ...text('V1', 'ben'),
          kind: 'video',
          text: undefined,
          mediaUrl: '/api/next/blinks/media/V1',
          thumbUrl: '/api/next/blinks/thumb/V1',
          durationMs: 12_000,
          mediaType: 'video/mp4',
          width: 720,
          height: 1280,
        },
      ]),
    );
    await show(['ben']);
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Position in this blink' });
    expect(slider.max).toBe('12000');
    fireEvent.input(slider, { target: { value: '7000' } });
    expect(document.querySelector('video')!.currentTime).toBe(7);
    expect(screen.getByText('0:07')).toBeTruthy();
    expect(screen.getByText('0:12')).toBeTruthy();
  });

  it('sends a reply or a reaction to the chat with the person', async () => {
    api.lists.set('ben', person('ben', [text('B1', 'ben')]));
    await show(['ben']);
    const box = screen.getByRole('textbox', { name: 'Reply to Ben…' });
    fireEvent.focus(box);
    fireEvent.input(box, { target: { value: 'Nice one' } });
    // Typing holds the blink.
    await wait(STILL_MS * 2);
    expect(screen.getByText('Text B1')).toBeTruthy();
    fireEvent.submit(box.closest('form')!);
    await flush();
    expect(actions.ensureAction).toHaveBeenCalledWith('chat.blink-reply');
    const [, ctx] = actions.runAction.mock.calls[0] as [unknown, { selection: unknown[] }];
    expect(ctx.selection).toEqual([
      {
        kind: 'person',
        id: 'ben',
        title: 'Replied to your blink: Nice one',
        url: '/blinks?reply=B1',
      },
    ]);
    expect((box as HTMLInputElement).value).toBe('');
    fireEvent.click(within(screen.getByRole('group', { name: 'Quick reactions' })).getByRole('button', { name: 'React with ❤️' }));
    await flush();
    const [, again] = actions.runAction.mock.calls[1] as [unknown, { selection: { title: string }[] }];
    expect(again.selection[0]?.title).toBe('Replied to your blink: ❤️');
  });

  it('shows your own blink with who saw it, and deletes it', async () => {
    api.lists.set('ana', person('ana', [text('A1', 'ana', { seen: true, views: 2 }), text('A2', 'ana', { seen: true, views: 0 })]));
    api.viewers.mockResolvedValue({
      id: 'A1',
      count: 2,
      viewers: [
        {
          username: 'ben',
          name: 'Ben',
          avatarUrl: '/api/avatar/ben',
          at: NOW - 60_000,
        },
        {
          username: 'cleo',
          name: 'Cleo',
          avatarUrl: '/api/avatar/cleo',
          at: NOW - 120_000,
        },
      ],
    });
    const { onClose, onChange } = await show(['ana']);
    expect(screen.getByText('Your blinks')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(api.view).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Seen by 2/ }));
    await flush();
    const panel = screen.getByRole('region', { name: 'Seen by' });
    expect(within(panel).getByText('Ben')).toBeTruthy();
    expect(within(panel).getByText('Cleo')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Back to the blink' }));
    expect(screen.queryByRole('region', { name: 'Seen by' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete blink' }));
    await flush();
    expect(api.remove).toHaveBeenCalledWith('A1');
    expect(onChange).toHaveBeenCalled();
    expect(stage().getAttribute('aria-label')).toBe('Ana: blink 1 of 1');
    expect(screen.getByText('Not seen yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete blink' }));
    await flush();
    expect(api.remove).toHaveBeenCalledWith('A2');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('skips a person whose blinks are gone, and closes after the last', async () => {
    api.lists.set('cleo', person('cleo', [text('C1', 'cleo')]));
    const { onClose } = await show(['gone', 'cleo']);
    expect(stage().getAttribute('aria-label')).toBe('Cleo: blink 1 of 1');
    fireEvent.keyDown(stage(), { key: 'ArrowRight' });
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens at the blink asked for', async () => {
    api.lists.set('ana', person('ana', [text('A1', 'ana', { seen: true, views: 0 }), text('A2', 'ana', { seen: true, views: 1 })]));
    await show(['ana'], { startId: 'A2' });
    expect(stage().getAttribute('aria-label')).toBe('Ana: blink 2 of 2');
    expect(screen.getByText('Seen by 1')).toBeTruthy();
  });
});
