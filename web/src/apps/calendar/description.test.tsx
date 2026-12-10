// @vitest-environment jsdom
// HTML descriptions (Outlook and Google invites): shown through the kit's
// RichText, edited as text. jsdom, because happy-dom breaks DOMPurify.
import { render } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { changedProps, draftOf } from './draft';
import { descriptionText, isHtmlDescription } from './model/links';
import type { CalendarEvent } from './model/types';

const HTML = '<p>Agenda:</p><ul><li>Budget</li><li><b>Hiring</b></li></ul><p>Join <a href="https://example.com/meet">here</a><br>Thanks</p><script>alert(1)</script><img src="https://tracker.example/x.png">';
const TEXT = 'Agenda:\nBudget\nHiring\nJoin here\nThanks';

const invite: CalendarEvent = {
  id: 'e9',
  uid: 'u9',
  calendarIds: { cal1: true },
  title: 'Planning',
  description: HTML,
  descriptionContentType: 'text/html; charset=utf-8',
  start: '2026-12-16T10:00:00',
  timeZone: 'UTC',
  duration: 'PT1H',
};

describe('HTML descriptions', () => {
  it('are known by their content type', () => {
    expect(isHtmlDescription(invite)).toBe(true);
    expect(isHtmlDescription({ descriptionContentType: 'text/plain' })).toBe(false);
    expect(isHtmlDescription({})).toBe(false);
  });

  it('read as text with their lines, and nothing from scripts', () => {
    expect(descriptionText(invite)).toBe(TEXT);
    expect(descriptionText({ description: 'a <b> c', descriptionContentType: 'text/plain' })).toBe('a <b> c');
  });

  it('are edited as text, and become plain text only when edited', () => {
    const draft = draftOf(invite, 'a1/cal1', 'UTC');
    expect(draft.description).toBe(TEXT);
    const ctx = { displayZone: 'UTC', me: null };
    const moved = changedProps({ ...draft, title: 'Planning (moved)' }, invite, ctx);
    expect(moved).toMatchObject({ title: 'Planning (moved)' });
    expect(moved).not.toHaveProperty('description');
    expect(moved).not.toHaveProperty('descriptionContentType');
    expect(changedProps({ ...draft, description: 'Budget only' }, invite, ctx)).toMatchObject({ description: 'Budget only', descriptionContentType: 'text/plain' });
  });

  it('show formatted on the card, with nothing that loads or runs', async () => {
    const { DescriptionRow } = await import('./EventCard');
    const { container } = render(<DescriptionRow text={HTML} html />);
    const box = container.querySelector('.cal-card-description')!;
    expect(box.querySelector('b')?.textContent).toBe('Hiring');
    expect(box.querySelectorAll('li')).toHaveLength(2);
    expect(box.querySelector('script, img')).toBeNull();
    expect(box.textContent).not.toContain('<p>');
    expect(box.querySelector('a')?.getAttribute('target')).toBe('_blank');
  });

  it('leave plain ones as text, with their links', async () => {
    const { DescriptionRow } = await import('./EventCard');
    const { container } = render(<DescriptionRow text="Bring <b>notes</b>: https://example.com/doc" html={false} />);
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('Bring <b>notes</b>');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/doc');
  });
});
