// The tag picker: a filter, three states per tag (on, off, on for some of the
// mail), a new tag made from what was typed, and each tag marked with its own
// colour and first letter, so tags differ by more than colour.
import { fireEvent, render, screen } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSetting, setSetting, t } from '@shell';
import type { MailTagDef } from '../settings/defs';
import { keywordFor, TagPicker, type TriState } from './TagPicker';

const TAGS: MailTagDef[] = [
  { keyword: 'work', name: 'Work', color: 'blue' },
  { keyword: 'client', name: 'Client', color: '#ff0000' },
  { keyword: 'home', name: 'Home', color: 'green' },
];

beforeEach(async () => {
  await setSetting('mail.tags', TAGS);
});

describe('tag picker', () => {
  it('marks each tag with its colour and first letter', () => {
    render(<TagPicker start={new Map()} onDone={() => undefined} />);
    const marks = [...document.querySelectorAll<HTMLElement>('.mail-tag-mark')];
    expect(marks.map((mark) => mark.textContent)).toEqual(['W', 'C', 'H']);
    expect(marks[1]?.className).toContain('kit-tone-red');
    expect(marks[1]?.getAttribute('style')).toContain('#ff0000');
  });

  it('cycles a tag some of the mail has through on, off and back', () => {
    render(<TagPicker start={new Map<string, TriState>([['work', 'some']])} onDone={() => undefined} />);
    const work = screen.getByRole('checkbox', { name: 'Work' });
    expect(work.getAttribute('aria-checked')).toBe('mixed');
    fireEvent.click(work);
    expect(work.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(work);
    expect(work.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(work);
    expect(work.getAttribute('aria-checked')).toBe('mixed');
  });

  it('filters, makes a new tag from what was typed, and applies what changed', async () => {
    expect(keywordFor('Client X/Ünïcode')).toBe('client_x_unicode');
    const onDone = vi.fn();
    render(<TagPicker start={new Map<string, TriState>([['home', 'on']])} onDone={onDone} />);
    const filter = screen.getByRole('searchbox', { name: t('mail.tags.filter') });
    fireEvent.input(filter, { target: { value: 'cli' } });
    expect(screen.queryByRole('checkbox', { name: 'Work' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Client' })).toBeTruthy();

    fireEvent.input(filter, { target: { value: 'Travel' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.tags.createNamed', { name: 'Travel' }) }));
    await vi.waitFor(() => expect(getSetting<MailTagDef[]>('mail.tags').map((tag) => tag.name)).toContain('Travel'));

    fireEvent.input(filter, { target: { value: '' } });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Home' }));
    fireEvent.click(screen.getByRole('button', { name: t('mail.tags.apply') }));
    expect(onDone).toHaveBeenCalledWith({ travel: true, home: false });
  });
});
