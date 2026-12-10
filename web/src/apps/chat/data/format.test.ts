import { describe, expect, it } from 'vitest';
import { bodyText, chatPlain, isFormatted, mentionedNames, toEditable, toWireBody } from './format';

describe('chat body format (same wire as the old page)', () => {
  it('sends unformatted text as typed, not escaped', () => {
    expect(toWireBody('a < b & c\n\n\n\nnext')).toBe('a < b & c\n\nnext');
    expect(isFormatted(toWireBody('plain'))).toBe(false);
  });

  it('turns marks into the HTML subset and escapes the rest', () => {
    expect(toWireBody('**bold** and *it* and `x<y` <b>')).toBe(
      '<strong>bold</strong> and <em>it</em> and <code>x&lt;y</code> &lt;b&gt;',
    );
    expect(toWireBody('line one **b**\nline two')).toBe('line one <strong>b</strong><br>line two');
    expect(toWireBody('[docs](https://aird.example/d?a=1&b=2)')).toBe('<a href="https://aird.example/d?a=1&amp;b=2">docs</a>');
  });

  it('leaves unsafe or loose marks alone', () => {
    expect(toWireBody('[x](javascript:alert(1))')).toBe('[x](javascript:alert(1))');
    expect(toWireBody('2 * 3 * 4')).toBe('2 * 3 * 4');
    expect(toWireBody('snake_case_name')).toBe('snake_case_name');
  });

  it('reads bodies back for editing and previews', () => {
    const body = toWireBody('**bold** [docs](https://aird.example/d) `c` *i*\nnext');
    expect(toEditable(body)).toBe('**bold** [docs](https://aird.example/d) `c` *i*\nnext');
    expect(bodyText(body)).toBe('bold docs c i\nnext');
    expect(toEditable('plain <3 text')).toBe('plain <3 text');
  });

  it('flattens old HTML-ish bodies like the old page', () => {
    expect(chatPlain('<div>a</div><div>b&amp;c</div>')).toBe('a\nb&c\n');
    expect(bodyText('<span>hi</span>&nbsp;there')).toBe('hi there');
  });

  it('finds mentions of members only', () => {
    expect(mentionedNames('hi @ben and @zed, also mail@x.y', ['ben', 'ana'])).toEqual(['ben']);
  });
});
