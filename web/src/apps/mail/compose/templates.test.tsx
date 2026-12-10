import { fireEvent, render, screen, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import type { Template } from '../settings/defs';
import { TemplatePicker, customFields, fillTemplate, sortedTemplates, templateFields } from './templates';

const template = (fields: Partial<Template>): Template => ({ id: 't1', name: 'Hello', subject: '', html: '', ...fields });

describe('template fields', () => {
  it('fills in who it goes to and who sends it', () => {
    const fields = templateFields({ name: 'Ana Lima', email: 'ana@x.org' }, { id: 'i1', name: 'Bo Sales', email: 'bo@y.org' }, null);
    expect(fields).toMatchObject({ name: 'Ana Lima', first_name: 'Ana', my_name: 'Bo Sales' });
    expect(fields.date).not.toBe('');
    expect(templateFields({ email: 'ana@x.org' }, null, null)).toMatchObject({ name: 'ana@x.org', first_name: '', my_name: '' });
  });

  it('asks only for the template’s own fields, each once, with its default', () => {
    const known = { name: '', first_name: '', my_name: '', date: '' };
    const own = customFields(template({ subject: 'Offer for {{ company | your company }}', html: '<p>Hi {{first_name}}, {{company}} gets {{discount|10%}} off. {{note}}</p>' }), known);
    expect([...own.entries()]).toEqual([
      ['company', 'your company'],
      ['discount', '10%'],
      ['note', ''],
    ]);
  });

  it('fills each field: the value given, else its default; one with neither stays to be noticed', () => {
    const filled = fillTemplate(template({ subject: 'For {{company|you}}', html: '<p>Hi {{first_name|there}}, {{deal}} from {{my_name}} &amp; {{missing}}</p>' }), { first_name: '', company: 'Acme <UK>', deal: 'R&D', my_name: '' });
    expect(filled.subject).toBe('For Acme <UK>');
    expect(filled.html).toBe('<p>Hi there, R&#38;D from  &amp; {{missing}}</p>');
  });

  it('lists favourites first, then the ones used lately, then by name', () => {
    const list = [template({ id: 'a', name: 'Zed' }), template({ id: 'b', name: 'Alpha' }), template({ id: 'c', name: 'Mid', usedAt: 5 }), template({ id: 'd', name: 'Star', favourite: true })];
    expect(sortedTemplates(list).map((item) => item.id)).toEqual(['d', 'c', 'b', 'a']);
  });
});

describe('the template picker', () => {
  it('shows the ones used lately first, searches all of them, and picks one', async () => {
    await setSetting('mail.templates', [
      template({ id: 'a', name: 'Welcome', subject: 'Welcome aboard', usedAt: 10 }),
      template({ id: 'b', name: 'Invoice reminder', category: 'Billing', html: '<p>Your invoice is due</p>' }),
      template({ id: 'c', name: 'Thanks', favourite: true }),
    ]);
    const onDone = vi.fn();
    render(<TemplatePicker onDone={onDone} />);
    const recent = screen.getByRole('region', { name: t('mail.templates.recent') });
    expect(within(recent).getAllByRole('button').map((button) => button.textContent)).toEqual([expect.stringContaining('Welcome')]);
    const all = screen.getByRole('region', { name: t('mail.templates.all') });
    // Then the rest: favourites first, then by name.
    expect(within(all).getAllByRole('button').map((button) => button.querySelector('.mail-template-pick-name')?.firstChild?.textContent)).toEqual(['Thanks', 'Invoice reminder']);
    // Search looks in names, categories, subjects and text.
    fireEvent.input(screen.getByRole('searchbox', { name: t('mail.templates.search') }), { target: { value: 'billing due' } });
    const found = screen.getAllByRole('button').filter((button) => button.classList.contains('mail-template-pick'));
    expect(found).toHaveLength(1);
    fireEvent.click(found[0] as HTMLElement);
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }));
  });
});
