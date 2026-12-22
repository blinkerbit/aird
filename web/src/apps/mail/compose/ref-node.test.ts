// Reference chips in the rich editor: typed signs found at the cursor, a pick
// put in as one piece, its draft HTML and plain text, and a sent mail's links
// read back as chips (a draft reopened after Undo send).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PILL_STYLE } from '@lib/refs/mail';
import { createEditor, type MailEditor } from './editor';
import { chipLabel, chipText, readLink } from './ref-node';

let current: MailEditor | null = null;

function editor(html = ''): MailEditor {
  const element = document.createElement('div');
  document.body.append(element);
  current = createEditor({ element, html, placeholder: 'Write', label: 'Message', dir: 'auto', spellcheck: true, lang: '', onChange: vi.fn(), onImage: () => Promise.resolve(null), onFiles: vi.fn(), onSubmit: vi.fn() });
  return current;
}

afterEach(() => {
  current?.destroy();
  current = null;
  document.body.innerHTML = '';
});

const link = (html: string): HTMLElement => new DOMParser().parseFromString(html, 'text/html').body.firstElementChild as HTMLElement;

describe('a chip', () => {
  it('reads as its sign and title, and as its token in plain text', () => {
    expect(chipLabel({ kind: 'list', name: 'groceries', title: 'Groceries' })).toBe('$$ Groceries');
    expect(chipLabel({ kind: 'person', name: 'ravi', title: 'Ravi Kumar' })).toBe('@Ravi Kumar');
    expect(chipLabel({ kind: 'mail', name: 'invoice-ab12', title: '' })).toBe('>>invoice-ab12');
    expect(chipText({ kind: 'list', name: 'groceries', title: 'Groceries' })).toBe('$$groceries');
    expect(chipText({ kind: 'contact', name: '', title: 'Mo' })).toBe('@Mo');
  });

  it("reads a sent mail's links back: /r/ pills and Outlook-style mentions, nothing else", () => {
    const origin = 'https://aird.example';
    expect(readLink(link(`<a href="${origin}/r/list/groceries" style="${PILL_STYLE}">$$ Groceries</a>`), origin)).toEqual({ kind: 'list', name: 'groceries', title: 'Groceries', email: '', target: '' });
    expect(readLink(link('<a href="mailto:ravi@aird.example">@Ravi</a>'), origin)).toEqual({ kind: 'contact', name: '', title: 'Ravi', email: 'ravi@aird.example', target: '' });
    expect(readLink(link('<a href="mailto:ravi@aird.example">Ravi</a>'), origin)).toBeNull();
    expect(readLink(link('<a href="https://elsewhere.example/r/list/x">$$ X</a>'), origin)).toBeNull();
    expect(readLink(link(`<a href="${origin}/files">Files</a>`), origin)).toBeNull();
  });
});

describe('references in the rich editor', () => {
  it('finds a sign being typed at the cursor, after other chips too', () => {
    const api = editor('<p>Hi</p>');
    api.focus('end');
    api.insertHTML(' $$gro');
    expect(api.refAt()).toMatchObject({ trigger: { kind: 'list', query: 'gro' } });
    const found = api.refAt();
    if (!found) throw new Error('no trigger');
    api.insertRef(found.from, found.to, { kind: 'list', name: 'groceries', title: 'Groceries', email: '', target: '' });
    // A chip, then a space; nothing is being typed any more.
    expect(api.getHTML()).toBe('<p>Hi <span data-aird-ref="list:groceries" data-title="Groceries" class="aird-chip" data-kind="list">$$ Groceries</span> </p>');
    expect(api.getText('\n')).toBe('Hi $$groceries ');
    expect(api.refAt()).toBeNull();
    api.insertHTML('>>inv');
    expect(api.refAt()).toMatchObject({ trigger: { kind: 'mail', query: 'inv' } });
    expect(api.chips()).toEqual([{ kind: 'list', name: 'groceries', title: 'Groceries', email: '', target: '' }]);
  });

  it('puts a chip at the cursor (the picker) with a space on each side, and keeps a person their address', () => {
    const api = editor('<p>Hello</p>');
    api.focus('end');
    api.insertRefHere({ kind: 'person', name: 'ravi', title: 'Ravi', email: 'ravi@aird.example', target: '' });
    expect(api.getHTML()).toBe('<p>Hello <span data-aird-ref="person:ravi" data-title="Ravi" class="aird-chip" data-kind="person" data-email="ravi@aird.example">@Ravi</span> </p>');
    expect(api.chips()[0]?.email).toBe('ravi@aird.example');
  });

  it('opens a draft with chips as chips, and a sent mail with its pill links and mentions as chips', () => {
    const draft = editor('<p><span data-aird-ref="file:plan-ab12" data-title="plan.pdf" data-target="Docs/plan.pdf">~/ plan.pdf</span></p>');
    expect(draft.chips()).toEqual([{ kind: 'file', name: 'plan-ab12', title: 'plan.pdf', email: '', target: 'Docs/plan.pdf' }]);
    draft.destroy();
    const sent = editor(`<p>See <a href="${location.origin}/r/poll/lunch" style="${PILL_STYLE}">%% Lunch?</a> and <a href="mailto:mo@else.example">@Mo</a> and <a href="https://x.example">a link</a></p>`);
    expect(sent.chips()).toEqual([
      { kind: 'poll', name: 'lunch', title: 'Lunch?', email: '', target: '' },
      { kind: 'contact', name: '', title: 'Mo', email: 'mo@else.example', target: '' },
    ]);
    expect(sent.getHTML()).toContain('<a target="_blank" rel="noopener noreferrer nofollow" href="https://x.example">a link</a>');
    expect(sent.getText('\n')).toBe('See %%lunch and @Mo and a link');
  });

  it('ignores a chip made up in pasted HTML that has no kind it knows', () => {
    const api = editor('<p><span data-aird-ref="bogus:x" data-title="X">X</span><span data-aird-ref="list:">Y</span></p>');
    expect(api.chips()).toEqual([]);
    expect(api.getText('\n')).toBe('XY');
  });
});
