// Opening a single .eml from the device (Settings → Import and export): the
// server reads it without keeping it, and it shows in a dialog under its subject.
import { fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEngine, stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import { MailDialogs } from '../pickers/host';
import { openEml } from './pages/io';

const EML = 'From: Ben <ben@example.com>\r\nSubject: Minutes\r\n\r\nNotes from Thursday.\r\n';

afterEach(() => {
  stopEngine();
  vi.restoreAllMocks();
});

describe('Open a message file', () => {
  it('has the server read it, keeps nothing, and shows it under its subject', { timeout: 20_000 }, async () => {
    const fake = new FakeJmap();
    startTestEngine({ server: fake });
    const engine = getEngine();
    const jmap = engine.jmap.bind(engine);
    const methods: string[] = [];
    // The fake server has no Email/parse: answer it as Stalwart does.
    vi.spyOn(engine, 'jmap').mockImplementation((calls) => {
      methods.push(...calls.map((call) => call[0]));
      const [first] = calls;
      if (first?.[0] !== 'Email/parse') return jmap(calls);
      const [blobId = ''] = first[1].blobIds as readonly string[];
      const part = { partId: '1', type: 'text/plain' };
      return Promise.resolve([{ parsed: { [blobId]: { subject: 'Minutes', textBody: [part], htmlBody: [part], bodyValues: { 1: { value: 'Notes from Thursday.' } } } } }]);
    });
    render(<MailDialogs />);
    const opened = openEml(fake.accountId, new File([EML], 'minutes.eml', { type: 'message/rfc822' }));
    const dialog = await screen.findByRole('dialog', { name: 'Minutes' }, { timeout: 10_000 });
    expect(methods[0]).toBe('Email/parse');
    expect(methods.some((method) => method === 'Email/import' || method === 'Email/set')).toBe(false);
    expect(fake.all('Email')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await opened;
  });
});
