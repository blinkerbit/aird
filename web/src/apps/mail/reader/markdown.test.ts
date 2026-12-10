// Markdown attachments, formatted: a fixed set of tags on escaped text.
import { describe, expect, it } from 'vitest';
import { inline, markdownToHtml } from './markdown';

describe('markdown', () => {
  it('escapes HTML in the text', () => {
    const html = markdownToHtml('<script>alert(1)</script> <img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&#60;script&#62;');
  });

  it('links only http, https and mailto, and never fetches pictures', () => {
    expect(inline('[site](https://example.com/a_b_c)')).toBe('<a href="https://example.com/a_b_c">site</a>');
    expect(inline('[x](javascript:alert(1))')).not.toContain('<a');
    expect(inline('[x](data:text/html,hi)')).not.toContain('<a');
    expect(inline('![logo](https://example.com/logo.png)')).toBe('<a href="https://example.com/logo.png">logo</a>');
    expect(markdownToHtml('&lt;https://example.com&gt;')).not.toContain('<a');
    expect(markdownToHtml('<https://example.com/x>')).toContain('<a href="https://example.com/x">https://example.com/x</a>');
  });

  it('marks emphasis, but not inside code or links', () => {
    expect(inline('**bold**, *em*, _em_, ~~gone~~')).toBe('<strong>bold</strong>, <em>em</em>, <em>em</em>, <del>gone</del>');
    expect(inline('`a_b_c *d*`')).toBe('<code>a_b_c *d*</code>');
    expect(inline('snake_case_name')).toBe('snake_case_name');
  });

  it('makes headings, lists, quotes, rules and code blocks', () => {
    const html = markdownToHtml(['# Title #', '', 'Some *text*', 'goes on.', '', '- one', '- two', '  more', '', '1. first', '2) second', '', '> quoted', '> > nested', '', '---', '', '```', '<b>raw</b>', '```'].join('\n'));
    expect(html).toBe(
      [
        '<h1>Title</h1>',
        '<p>Some <em>text</em><br>goes on.</p>',
        '<ul><li>one</li><li>two more</li></ul>',
        '<ol><li>first</li><li>second</li></ol>',
        '<blockquote><p>quoted</p>\n<blockquote><p>nested</p></blockquote></blockquote>',
        '<hr>',
        '<pre><code>&#60;b&#62;raw&#60;/b&#62;</code></pre>',
      ].join('\n'),
    );
  });

  it('closes an unfinished code block and copes with unclosed brackets', () => {
    expect(markdownToHtml('```\ncode')).toBe('<pre><code>code</code></pre>');
    expect(markdownToHtml('['.repeat(5000))).toContain('[[[');
  });
});
