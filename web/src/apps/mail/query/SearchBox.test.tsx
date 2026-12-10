// The search box keeps what is typed, searches it on Enter (the URL's ?q=),
// and leaves the search from its clear button; the bar under it takes filters
// out one at a time and links to saving and rules.
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import type { MailRoute } from '../state/route';
import { MailSearch, SearchBar } from './SearchBox';

const navigate = vi.hoisted(() => vi.fn<(url: string, options?: { readonly replace?: boolean }) => void>());
vi.mock('@shell', async (load) => ({ ...(await load<Record<string, unknown>>()), navigate }));

const route = (fields: Partial<MailRoute> = {}): MailRoute => ({ account: null, box: null, view: null, q: '', scope: 'mail', email: null, emailAccount: null, reader: null, compose: null, ...fields });
const lastUrl = () => new URL(navigate.mock.calls.at(-1)?.[0] ?? '/', 'https://mail.test');

afterEach(() => navigate.mockReset());

describe('mail search box', () => {
  it('keeps what is typed and searches it on Enter', () => {
    render(<MailSearch route={route({ box: 'work' })} plan={null} sets={new Map()} />);
    const box = screen.getByRole<HTMLInputElement>('combobox', { name: t('mail.search.label') });
    fireEvent.input(box, { target: { value: 'from:ana report' } });
    expect(box.value).toBe('from:ana report');
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(lastUrl().searchParams.get('q')).toBe('from:ana report');
  });

  it('leaves the search from the clear button', () => {
    render(<MailSearch route={route({ q: 'report' })} plan={null} sets={new Map()} />);
    expect(screen.getByRole<HTMLInputElement>('combobox').value).toBe('report');
    fireEvent.click(screen.getByRole('button', { name: t('core.action.clear') }));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(lastUrl().searchParams.get('q')).toBeNull();
  });

  it('opens the search options', () => {
    render(<MailSearch route={route({ q: 'from:ana is:unread' })} plan={null} sets={new Map()} />);
    fireEvent.click(screen.getByRole('button', { name: t('mail.search.options') }));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: t('mail.search.from') }).value).toBe('ana');
    fireEvent.input(screen.getByRole('textbox', { name: t('mail.search.subject') }), { target: { value: 'plan' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.search.run') }));
    expect(lastUrl().searchParams.get('q')).toBe('from:ana subject:plan is:unread');
  });
});

describe('search bar', () => {
  it('takes one filter out, saves, makes a rule and clears', () => {
    render(<SearchBar route={route({ q: 'from:ana is:unread report' })} plan={null} />);
    fireEvent.click(screen.getByRole('button', { name: t('core.action.removeNamed', { name: t('mail.search.chip', { field: t('core.query.field.from'), value: 'ana' }) }) }));
    expect(lastUrl().searchParams.get('q')).toBe('is:unread report');
    fireEvent.click(screen.getByRole('button', { name: t('mail.search.makeRule') }));
    expect(lastUrl().pathname).toBe('/mail/settings/rules');
    expect(lastUrl().searchParams.get('new')).toBe('from:ana is:unread report');
    fireEvent.click(screen.getByRole('button', { name: t('mail.search.clear') }));
    expect(lastUrl().searchParams.get('q')).toBeNull();
    expect(screen.getByRole('button', { name: t('mail.search.save') })).toBeTruthy();
  });

  it('shows nothing when not searching', () => {
    const { container } = render(<SearchBar route={route()} plan={null} />);
    expect(container.textContent).toBe('');
  });
});
