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

  it('shows underline, strikethrough, lists and tables, with no attributes kept', () => {
    const out = html(
      richText(
        '<u>u</u> <s>s</s> <del>d</del> <strike>k</strike><ul style="color:red"><li>one @ben</li></ul><ol><li>two</li></ol>' +
          '<table class="x" onclick="bad()"><thead><tr><th>Name</th></tr></thead>\n<tbody><tr><td><strong>Tea</strong></td></tr></tbody></table>',
        { mentions: new Set(['ben']) },
      ),
    );
    expect(out).toContain('<u>u</u> <s>s</s> <s>d</s> <s>k</s>');
    expect(out).toContain('<ul><li>one <span class="chat-mention">@ben</span></li></ul><ol><li>two</li></ol>');
    // A table scrolls sideways inside the bubble; whitespace between rows is dropped.
    expect(out).toContain('<div class="chat-table-wrap"><table class="chat-table"><thead><tr><th>Name</th></tr></thead><tbody><tr><td><strong>Tea</strong></td></tr></tbody></table></div>');
    expect(out).not.toMatch(/style=|onclick|class="x"/);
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

  it('turns list, poll and meeting tokens into buttons only at the start of a word', () => {
    const collab = (token: string) => (token === '#123' ? null : <button type="button">{token}</button>);
    const out = html(richText('see #groceries-dec, //standup and $$lunch; C#x https://a.example//b #123', { collab }));
    expect(out).toContain('<button type="button">#groceries-dec</button>');
    expect(out).toContain('<button type="button">//standup</button>');
    expect(out).toContain('<button type="button">$$lunch</button>');
    expect(out).not.toContain('>#x<');
    expect(out).toContain('href="https://a.example//b"');
    expect(out).not.toContain('>#123<');
  });

  it('gives plain text for previews', () => {
    expect(plainText('<p>one</p><p>two<br>three</p>')).toBe('one\ntwo\nthree');
    expect(plainText('a &amp; b')).toBe('a & b');
    expect(plainText('<ul><li>milk</li><li>tea</li></ul><table><tr><td>A</td><td>1</td></tr></table>')).toBe('• milk\n• tea\nA | 1');
  });
});
