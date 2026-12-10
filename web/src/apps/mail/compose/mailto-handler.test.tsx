import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import { readCompose } from '../state/compose-route';
import { MailtoHandler } from './mailto-handler';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mailto: links', () => {
  it('asks the browser to open mailto: links as a new message here', () => {
    const register = vi.fn();
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'registerProtocolHandler', { value: register, configurable: true });
    render(<MailtoHandler />);
    fireEvent.click(screen.getByRole('button', { name: t('mail.settings.mailtoButton') }));
    expect(register).toHaveBeenCalledWith('mailto', `${location.origin}/mail?compose=%s`);
    // What the browser then opens: the link, as the message to write.
    expect(readCompose(decodeURIComponent('mailto%3Aana%40x.example%3Fsubject%3DHi'))).toMatchObject({ mode: 'mailto', mailto: 'mailto:ana@x.example?subject=Hi' });
  });

  it('offers nothing where the browser can’t', () => {
    vi.stubGlobal('isSecureContext', false);
    render(<MailtoHandler />);
    expect(screen.queryByRole('button', { name: t('mail.settings.mailtoButton') })).toBeNull();
  });
});
