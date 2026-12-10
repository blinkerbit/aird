// Replying from the reader: the quick reply box or the buttons under the
// conversation, and a reply docked there instead of over the reader.
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import type { MailRoute } from '../state/route';
import { composerInPane, dockedReply, ReplyArea } from './reply';

const openComposer = vi.hoisted(() => vi.fn());
vi.mock('../state/windows', async (load) => ({ ...(await load<Record<string, unknown>>()), openComposer }));

const route = (fields: Partial<MailRoute> = {}): MailRoute => ({ account: null, box: null, view: null, q: '', scope: 'mail', email: 'm1', emailAccount: null, reader: null, compose: null, ...fields });
const area = () => render(<ReplyArea route={route()} account="a1" emailId="m3" name="Ana" sets={new Map()} />);

afterEach(async () => {
  cleanup();
  openComposer.mockReset();
  await setSetting('mail.quick_reply', true);
  await setSetting('mail.reply_docked', true);
  await setSetting('mail.compose_window', 'docked');
});

describe('replying from the reader', () => {
  it('offers a quick reply box that opens a reply to the newest message', () => {
    area();
    fireEvent.click(screen.getByRole('button', { name: t('mail.reader.quickReply', { name: 'Ana' }) }));
    expect(openComposer).toHaveBeenCalledWith('reply:a1:m3', expect.objectContaining({ email: 'm1' }));
    expect(screen.getByRole('button', { name: t('mail.action.replyAll') })).toBeTruthy();
  });

  it('shows the plain buttons with the quick reply box off', async () => {
    await setSetting('mail.quick_reply', false);
    area();
    expect(screen.getByRole('button', { name: t('mail.action.reply') })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('mail.action.forward') }));
    expect(openComposer).toHaveBeenCalledWith('forward:a1:m3', expect.anything());
  });

  it('docks replies under the conversation, but not new mail, a full-screen composer or with docking off', async () => {
    const reply = route({ compose: 'reply:a1:m3' });
    expect(dockedReply(reply)).toBe(true);
    expect(composerInPane(reply)).toBe(false);
    expect(dockedReply(route({ compose: 'new' }))).toBe(false);
    expect(composerInPane(route({ compose: 'new' }))).toBe(true);
    expect(dockedReply(route({ compose: 'reply:a1:m3', email: null }))).toBe(false);
    expect(dockedReply(route({ compose: 'reply:a1:m3', solo: true }))).toBe(false);
    expect(composerInPane(route())).toBe(false);
    await setSetting('mail.compose_window', 'full');
    expect(dockedReply(reply)).toBe(false);
    await setSetting('mail.compose_window', 'docked');
    await setSetting('mail.reply_docked', false);
    expect(dockedReply(reply)).toBe(false);
  });
});
