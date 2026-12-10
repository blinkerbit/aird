import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting } from '@shell';
import { composeValue, draftValue, readCompose, sharedCompose } from './compose-route';
import { readRoute } from './route';
import { minimise, minimised, openComposer, openDraft, popOutMessage, unminimise, windowName } from './windows';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), navigate }));

const open = vi.fn();

beforeEach(async () => {
  navigate.mockClear();
  open.mockReset();
  open.mockReturnValue({ focus: () => undefined });
  vi.stubGlobal('open', open);
  minimised.value = [];
  await setSetting('mail.compose_window', 'docked');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const reading = readRoute({ account: 'a1', email: 'e1' });

describe('where a composer opens', () => {
  it('beside the list, or over the whole screen, as the setting says', async () => {
    openComposer('new', reading);
    expect(navigate).toHaveBeenLastCalledWith('/mail?account=a1&email=e1&compose=new', {});
    await setSetting('mail.compose_window', 'full');
    openComposer('reply:a1:e1', reading);
    expect(navigate).toHaveBeenLastCalledWith('/mail?account=a1&email=e1&reader=full&compose=reply%3Aa1%3Ae1', {});
    expect(open).not.toHaveBeenCalled();
  });

  it('in a window of its own, one per draft (a new message gets a new one)', async () => {
    await setSetting('mail.compose_window', 'window');
    openDraft('a1', 'd1', reading);
    expect(open).toHaveBeenLastCalledWith('/mail?account=a1&compose=draft%3Aa1%3Ad1&solo=1', 'aird-mail-compose-draft_a1_d1', 'popup,width=760,height=800');
    openComposer('new', reading);
    openComposer('new', reading);
    const names = open.mock.calls.slice(1).map((call) => String(call[1]));
    expect(names[0]).toMatch(/^aird-mail-compose-[\w-]+$/);
    expect(names[0]).not.toBe(names[1]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('stays here when the browser blocks the window, and inside a window of its own', async () => {
    await setSetting('mail.compose_window', 'window');
    open.mockReturnValue(null);
    openComposer('new', reading);
    expect(navigate).toHaveBeenLastCalledWith('/mail?account=a1&email=e1&compose=new', {});
    open.mockClear();
    openComposer('reply:a1:e1', readRoute({ account: 'a1', email: 'e1', solo: '1' }));
    expect(open).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenLastCalledWith('/mail?account=a1&email=e1&compose=reply%3Aa1%3Ae1&solo=1', {});
  });

  it('opens a message in a window of its own', () => {
    expect(popOutMessage('a1', 'e1')).toBe(true);
    expect(open).toHaveBeenLastCalledWith('/mail?account=a1&email=e1&solo=1', 'aird-mail-read-a1-e1', 'popup,width=980,height=840');
    expect(windowName('compose', 'mailto:ana@x.example?subject=Hi there')).toBe('aird-mail-compose-mailto_ana_x_example_subject_Hi_there');
  });
});

describe('drafts put aside', () => {
  it('waits in the bar, each once and at most six, and leaves it when opened', () => {
    for (let n = 1; n <= 7; n += 1) minimise({ account: 'a1', id: `d${n}`, subject: `Draft ${n}`, to: '' });
    minimise({ account: 'a1', id: 'd4', subject: 'Draft 4, changed', to: 'Ben' });
    expect(minimised.value.map((item) => item.id)).toEqual(['d2', 'd3', 'd5', 'd6', 'd7', 'd4']);
    openDraft('a1', 'd5', reading);
    expect(minimised.value.map((item) => item.id)).toEqual(['d2', 'd3', 'd6', 'd7', 'd4']);
    unminimise('a1', 'd2');
    expect(minimised.value.map((item) => item.id)).toEqual(['d3', 'd6', 'd7', 'd4']);
  });
});

describe('the ?compose= value', () => {
  it('round-trips each way of writing', () => {
    expect(readCompose(composeValue({ mode: 'attach', account: 'a1', emailId: 'e1', emailIds: ['e1', 'e2'] }))).toEqual({ mode: 'attach', account: 'a1', emailId: 'e1', emailIds: ['e1', 'e2'], mailto: null });
    expect(readCompose('redirect:a1:e1,e2')).toEqual({ mode: 'redirect', account: 'a1', emailId: 'e1', emailIds: ['e1'], mailto: null });
    expect(readCompose(draftValue('a1', 'd1'))?.mode).toBe('draft');
    expect(readCompose('MAILTO:ana@x.example')).toMatchObject({ mode: 'mailto', mailto: 'MAILTO:ana@x.example' });
    expect(readCompose('nonsense')?.mode).toBe('new');
    expect(readCompose(null)).toBeNull();
  });

  it('turns something shared from another app into a new message', () => {
    expect(sharedCompose({ share_title: 'A page', share_text: 'Look at this', share_url: 'https://x.example/a?b=1' })).toBe('mailto:?subject=A%20page&body=Look%20at%20this%0A%0Ahttps%3A%2F%2Fx.example%2Fa%3Fb%3D1');
    expect(sharedCompose({ account: 'a1' })).toBeNull();
  });
});
