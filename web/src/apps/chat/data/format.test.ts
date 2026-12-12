import { describe, expect, it } from 'vitest';
import { bodyText, chatPlain, isFormatted, mentionedNames, toEditable } from './format';

describe('chat body format (same wire as the old page)', () => {
  it('tells formatted bodies from plain text, old and new tags alike', () => {
    expect(isFormatted('a < b & c')).toBe(false);
    expect(isFormatted('2 * 3 * 4 and **not bold**')).toBe(false);
    for (const tag of ['strong', 'em', 'b', 'i', 'u', 's', 'del', 'strike', 'code', 'ul', 'ol', 'li', 'table', 'tr', 'td', 'th']) {
      expect(isFormatted(`<${tag}>x</${tag}>`)).toBe(true);
    }
  });

  it('reads bodies back for editing and previews', () => {
    const body = '<strong>bold</strong> <a href="https://aird.example/d">docs</a> <code>c</code> <em>i</em><br>next';
    // The editor reads a formatted body as HTML; plain text stays text.
    expect(toEditable(body)).toBe(body);
    expect(bodyText(body)).toBe('bold docs c i\nnext');
    expect(toEditable('plain <3 text')).toBe('plain <3 text');
  });

  it('turns lists and tables into readable text for previews, copy and notifications', () => {
    expect(bodyText('Plan:<ul><li>milk</li><li><strong>bread</strong></li></ul>then')).toBe('Plan:\n• milk\n• bread\nthen');
    expect(bodyText('<ol><li>one</li><li>two</li></ol>')).toBe('• one\n• two');
    expect(bodyText('<table><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td>Tea</td><td><u>2</u></td></tr></tbody></table>')).toBe('Name | Qty\nTea | 2');
    expect(bodyText('<s>old</s> new')).toBe('old new');
  });

  it('flattens old HTML-ish bodies like the old page', () => {
    expect(chatPlain('<div>a</div><div>b&amp;c</div>')).toBe('a\nb&c\n');
    expect(bodyText('<span>hi</span>&nbsp;there')).toBe('hi there');
  });

  it('finds mentions of members only', () => {
    expect(mentionedNames('hi @ben and @zed, also mail@x.y', ['ben', 'ana'])).toEqual(['ben']);
  });
});
