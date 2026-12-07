import { describe, expect, it } from 'vitest';
import { giphyMediaUrl, giphyPage } from '/static/js/giphy-url.js';

describe('giphy urls', () => {
  it('keeps giphy media hosts', () => {
    expect(giphyMediaUrl('https://media.giphy.com/media/abc/200w.gif')).toBe(
      'https://media.giphy.com/media/abc/200w.gif',
    );
    expect(giphyMediaUrl('https://media2.giphy.com/media/abc/100w.gif')).toContain('media2.giphy.com');
    expect(giphyMediaUrl('http://media.giphy.com/a.gif')).toBe('');
    expect(giphyMediaUrl('https://evil.example/a.gif')).toBe('');
    expect(giphyMediaUrl('https://user:pass@media.giphy.com/a.gif')).toBe('');
  });

  it('falls back to the giphy page', () => {
    expect(giphyPage('https://giphy.com/gifs/abc123', 'abc123')).toBe('https://giphy.com/gifs/abc123');
    expect(giphyPage('https://evil.example/x', 'abc123')).toBe('https://giphy.com/gifs/abc123');
  });
});
