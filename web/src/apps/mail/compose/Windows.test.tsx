import { act, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import { readRoute } from '../state/route';
import { minimise, minimised, soloOutcome } from '../state/windows';
import { DraftBar, SoloDone } from './Windows';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), navigate }));

beforeEach(async () => {
  navigate.mockReset();
  minimised.value = [];
  soloOutcome.value = null;
  await setSetting('mail.compose_window', 'docked');
  await setSetting('mail.undo_send', 10);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the continue-draft bar', () => {
  it('lists drafts put aside; one press continues one, the cross forgets it', () => {
    minimise({ account: 'a1', id: 'd1', subject: 'Plans', to: 'Ben' });
    minimise({ account: 'a1', id: 'd2', subject: '', to: '' });
    render(<DraftBar route={readRoute({ account: 'a1' })} />);
    expect(screen.getByRole('region', { name: t('mail.window.bar') })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Plans`) }));
    expect(navigate).toHaveBeenCalledWith('/mail?account=a1&compose=draft%3Aa1%3Ad1', {});
    expect(minimised.value.map((item) => item.id)).toEqual(['d2']);
    fireEvent.click(screen.getByRole('button', { name: t('mail.window.forget', { subject: t('mail.compose.newTitle') }) }));
    expect(minimised.value).toEqual([]);
  });
});

describe('a popped-out window when its message is gone', () => {
  it('says how it ended, closes itself once Undo has had its time, and offers Mail if the browser won’t', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    vi.stubGlobal('close', close);
    soloOutcome.value = 'sent';
    render(<SoloDone />);
    expect(screen.getByRole('status').textContent).toContain(t('mail.window.sent'));
    // Undo is 10 seconds: the window waits 13.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(close).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(close).toHaveBeenCalledOnce();
    // Still open (the browser refused): a way back to Mail instead.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    fireEvent.click(screen.getByRole('button', { name: t('mail.window.toMail') }));
    expect(navigate).toHaveBeenCalledWith('/mail');
  });
});
