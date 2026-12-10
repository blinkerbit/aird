// The "You're out of office" banner above the mail, against the in-memory JMAP
// server: it shows while the server's reply is on, and Turn off switches the
// reply off, with Undo to put it back.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { setSetting } from '@shell';
import { loadSession } from '../data/accounts';
import { AWAY_SETTING } from './away-state';
import { AwayBanner } from './AwayBanner';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

describe('Out of office banner', () => {
  let fake: FakeJmap;

  beforeEach(async () => {
    fake = new FakeJmap({ username: 'ana' });
    fake.put('VacationResponse', [{ id: 'singleton', isEnabled: true, fromDate: null, toDate: iso(Date.now() + 2 * DAY), subject: 'Away', textBody: 'Back soon.', htmlBody: null }]);
    startTestEngine({ server: fake });
    await loadSession();
    await setSetting(AWAY_SETTING, {});
    toasts.value = [];
  });

  afterEach(() => stopEngine());

  it("says you're out of office until when; Turn off switches the reply off, and Undo puts it back", { timeout: 15_000 }, async () => {
    render(<AwayBanner account={fake.accountId} />);
    const banner = await screen.findByRole('status', {}, { timeout: 8000 });
    expect(banner.textContent).toMatch(/^You're out of office until .+: people who write to you get your automatic reply\.EditTurn off$/);
    fireEvent.click(within(banner).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(fake.get('VacationResponse', 'singleton')?.isEnabled).toBe(false), { timeout: 8000 });
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    const done = await waitFor(() => {
      const found = toasts.value.find((item) => item.message === 'Out-of-office reply is off');
      expect(found?.tone).toBe('success');
      return found;
    });
    await done?.undo?.();
    await waitFor(() => expect(fake.get('VacationResponse', 'singleton')?.isEnabled).toBe(true), { timeout: 8000 });
    expect(await screen.findByRole('status', {}, { timeout: 8000 })).toBeTruthy();
  });

  it('stays away while the reply is off', { timeout: 15_000 }, async () => {
    fake.patch('VacationResponse', 'singleton', { isEnabled: false });
    render(<AwayBanner account={fake.accountId} />);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByRole('status')).toBeNull();
  });
});
