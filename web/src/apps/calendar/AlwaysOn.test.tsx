// Calendar reminders shown the calendar's way: Join when the event has a meeting
// link (else Open), and Snooze, which shows the reminder again later.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Notify } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import CalendarAlerts, { SNOOZE_MS } from './AlwaysOn';

const shell = vi.hoisted(() => ({
  renderers: new Map<string, (notice: Notify) => boolean | void>(),
  urls: [] as string[],
}));

vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    navigate: (url: string) => {
      shell.urls.push(url);
    },
    registerNoticeRenderer: (kind: string, render: (notice: Notify) => boolean | void) => {
      shell.renderers.set(kind, render);
      return () => shell.renderers.delete(kind);
    },
  };
});

const notice = (id: string): Notify => ({
  type: 'notify',
  notifyId: `n-${id}`,
  kind: 'calendar.alert',
  title: 'Design review',
  body: 'Today at 10:00',
  url: `/calendar?account=a1&event=${id}`,
  entity: { kind: 'calendar.event', id, accountId: 'a1', title: 'Design review' },
  at: Date.now(),
});

function start() {
  const server = new FakeJmap();
  server.put('CalendarEvent', [
    { id: 'e1', '@type': 'Event', uid: 'e1@test', calendarIds: { c1: true }, title: 'Design review', start: '2026-12-16T10:00:00', timeZone: 'UTC', duration: 'PT1H', virtualLocations: { v1: { '@type': 'VirtualLocation', uri: 'https://meet.example/abc' } } },
    { id: 'e2', '@type': 'Event', uid: 'e2@test', calendarIds: { c1: true }, title: 'Design review', start: '2026-12-16T10:00:00', timeZone: 'UTC', duration: 'PT1H' },
  ]);
  startTestEngine({ server });
  const view = render(
    <>
      <CalendarAlerts />
      <Toaster />
    </>,
  );
  const renderer = shell.renderers.get('calendar.alert');
  if (!renderer) throw new Error('no calendar.alert renderer');
  return { renderer, view };
}

describe('calendar reminders', () => {
  beforeEach(() => {
    shell.renderers.clear();
    shell.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    stopEngine();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('show the event with Join for its meeting link, and Snooze', async () => {
    const { renderer } = start();
    expect(renderer(notice('e1'))).not.toBe(false);
    expect(await screen.findByText('Design review · Today at 10:00')).toBeTruthy();
    const open = vi.spyOn(globalThis, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://meet.example/abc', '_blank', 'noopener,noreferrer'));
  });

  it('offer Open when there is no meeting link, and come back after Snooze', async () => {
    const { renderer } = start();
    renderer(notice('e2'));
    await screen.findByText('Design review · Today at 10:00');
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(shell.urls).toEqual(['/calendar?account=a1&event=e2']));

    renderer(notice('e2'));
    await screen.findByText('Design review · Today at 10:00');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(screen.getByRole('button', { name: 'Snooze 5 min' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText('Design review · Today at 10:00')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(SNOOZE_MS);
    });
    vi.useRealTimers();
    expect(await screen.findByText('Design review · Today at 10:00')).toBeTruthy();
  });

  it('unregisters when unmounted', () => {
    const { view } = start();
    act(() => view.unmount());
    expect(shell.renderers.has('calendar.alert')).toBe(false);
  });
});
