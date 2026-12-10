import { render } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { plainText, richText } from './rich-text';

function html(node: ReturnType<typeof richText>): string {
  const { container } = render(<p>{node}</p>);
  return container.innerHTML;
}

describe('chat rich text', () => {
  it('keeps the server subset and nothing else', () => {
    const out = html(richText('<strong>bold</strong> <em>it</em> <b>b</b> <i>i</i> <code>x</code><img src=x onerror=alert(1)><script>bad()</script>'));
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('<em>it</em>');
    expect(out).toContain('<strong>b</strong>');
    expect(out).toContain('<code>x</code>');
    expect(out).not.toContain('img');
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('<script');
  });

  it('allows only http(s) and mailto links, opened safely', () => {
    const out = html(richText('<a href="javascript:alert(1)">x</a> <a href="https://aird.example/p">y</a>'));
    expect(out).not.toContain('javascript:');
    expect(out).toContain('href="https://aird.example/p"');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it('turns plain text URLs into links and keeps line breaks', () => {
    const out = html(richText('see https://example.com/a.\nnext'));
    expect(out).toContain('<a href="https://example.com/a"');
    expect(out).toContain('<br>');
  });

  it('marks mentions only for members', () => {
    const out = html(richText('hi @ben and @eve', { mentions: new Set(['ben']) }));
    expect(out).toContain('<span class="chat-mention">@ben</span>');
    expect(out).not.toContain('@eve</span>');
  });

  it('gives plain text for previews', () => {
    expect(plainText('<p>one</p><p>two<br>three</p>')).toBe('one\ntwo\nthree');
    expect(plainText('a &amp; b')).toBe('a & b');
  });
});
