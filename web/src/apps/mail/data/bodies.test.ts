import { describe, expect, it, vi } from 'vitest';
import { assembleBody, escapeHtml, loadBody, textToHtml } from './bodies';
import type { EmailBodyPart, EmailBodyValue } from './types';

// The server's answer to Email/get, for loadBody.
const server = vi.hoisted(() => ({ email: null as Record<string, unknown> | null }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({ jmap: () => Promise.resolve([{ list: server.email ? [server.email] : [] }]) }),
}));

const values: Record<string, EmailBodyValue> = {
  html: { value: '<p>Hello <b>there</b></p><img src="cid:logo@x">' },
  text: { value: 'Hello there\n> quoted' },
  cut: { value: 'Long text', isTruncated: true },
  rich: { value: '<div>From <i>HTML</i></div>' },
};

describe('textToHtml', () => {
  it('escapes, keeps lines and nests quotes', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&#60;a href=&#34;x&#34;&#62;&#39;&#38;&#39;&#60;/a&#62;');
    expect(textToHtml('Hi\n\n> one\n>> two\n> > also two\nback')).toBe(
      [
        '<div class="aird-plain">Hi<br>',
        '<br>',
        '<blockquote type="cite">',
        'one<br>',
        '<blockquote type="cite">',
        'two<br>',
        'also two<br>',
        '</blockquote>',
        '</blockquote>',
        'back<br></div>',
      ].join('\n'),
    );
  });
});

describe('assembleBody', () => {
  it('uses the HTML part, the text part for text, and lists cid images', () => {
    const htmlParts: EmailBodyPart[] = [{ partId: 'html', type: 'text/html' }];
    const textParts: EmailBodyPart[] = [
      { partId: 'text', type: 'text/plain' },
      { partId: 'logo', blobId: 'b-logo', type: 'IMAGE/PNG', size: 120, cid: '<logo@x>', name: 'logo.png' },
    ];
    expect(assembleBody(htmlParts, textParts, values)).toEqual({
      html: values.html?.value,
      text: 'Hello there\n> quoted',
      rich: true,
      truncated: false,
      inline: [{ blobId: 'b-logo', type: 'image/png', size: 120, cid: 'logo@x', name: 'logo.png' }],
    });
  });

  it('turns text parts into HTML and places images without a Content-ID', () => {
    const htmlParts: EmailBodyPart[] = [
      { partId: 'text', type: 'text/plain' },
      { partId: 'img1', blobId: 'b1', type: 'image/jpeg', name: 'a <photo>.jpg' },
      { partId: 'img2', blobId: 'b2', type: 'image/gif', cid: '<pic@x>', size: 9 },
      { partId: 'img3', type: 'image/gif' },
      { partId: 'cut', type: 'text/plain' },
      { partId: 'missing', type: 'text/html' },
      { partId: 'zip', blobId: 'b3', type: 'application/zip' },
    ];
    const body = assembleBody(htmlParts, [], values);
    expect(body.html).toBe(
      [
        textToHtml('Hello there\n> quoted'),
        '<p><img src="cid:aird-inline-0" alt="a &#60;photo&#62;.jpg"></p>',
        textToHtml('Long text'),
      ].join('\n'),
    );
    expect(body.rich).toBe(false);
    expect(body.truncated).toBe(true);
    expect(body.inline).toEqual([
      { blobId: 'b1', type: 'image/jpeg', size: 0, cid: null, name: 'a <photo>.jpg' },
      { blobId: 'b2', type: 'image/gif', size: 9, cid: 'pic@x', name: null },
    ]);
    // No text part: the text comes from the HTML.
    expect(body.text).toBe('Hello there\n\nquoted\n\nLong text');
  });

  it('reads HTML text parts as text, and fills in a missing side from the other', () => {
    const onlyText = assembleBody([], [{ partId: 'rich', type: 'text/html' }, { partId: 'cut', type: 'text/plain' }, { partId: 'logo', type: 'image/png' }], values);
    expect(onlyText.text).toBe('From HTML\n\nLong text');
    expect(onlyText.html).toBe(textToHtml('From HTML\n\nLong text'));
    expect(onlyText.truncated).toBe(true);
    expect(onlyText.rich).toBe(false);
    expect(assembleBody([], [], {})).toEqual({ html: textToHtml(''), text: '', rich: false, truncated: false, inline: [] });
  });

  it('keeps an empty Content-ID as an image placed in the body', () => {
    const body = assembleBody([{ blobId: 'b1', type: 'image/png', cid: '<>' }], [{ blobId: 'b1', type: 'image/png', cid: '<>' }], {});
    expect(body.inline).toEqual([{ blobId: 'b1', type: 'image/png', size: 0, cid: '', name: null }]);
    expect(body.html).toBe('<p><img src="cid:aird-inline-0" alt=""></p>');
  });

  it('lists a cid image once, from whichever part names it first', () => {
    const htmlParts: EmailBodyPart[] = [{ partId: 'html', type: 'text/html' }, { blobId: 'b-a', type: 'application/octet-stream', cid: 'logo@x' }];
    const textParts: EmailBodyPart[] = [{ blobId: 'b-b', type: 'image/png', cid: '<logo@x>' }, { blobId: 'b-c', cid: 'other@x' }, { cid: 'noblob@x' }];
    expect(assembleBody(htmlParts, textParts, values).inline).toEqual([
      { blobId: 'b-a', type: 'application/octet-stream', size: 0, cid: 'logo@x', name: null },
      { blobId: 'b-c', type: '', size: 0, cid: 'other@x', name: null },
    ]);
  });
});

describe('loadBody', () => {
  it('adds inline attachments with a Content-ID the body does not list yet', async () => {
    server.email = {
      id: 'm1',
      bodyValues: { html: { value: '<p>Hi</p>' } },
      htmlBody: [
        { partId: 'html', type: 'text/html' },
        { blobId: 'b-logo', type: 'image/png', cid: '<logo@x>', size: 10 },
      ],
      textBody: [],
      attachments: [
        { blobId: 'b-logo2', type: 'image/png', cid: 'logo@x' },
        { blobId: 'b-sig', type: 'IMAGE/GIF', cid: '<sig@x>', size: 5, name: 'sig.gif' },
        { blobId: 'b-sig2', type: 'image/gif', cid: 'sig@x' },
        { blobId: 'b-empty', type: 'image/png', cid: '<>' },
        { type: 'image/png', cid: '<noblob@x>' },
        { blobId: 'b-plain', type: 'application/pdf', cid: null },
        { blobId: 'b-none', type: 'image/png' },
      ],
    };
    const body = await loadBody('a1', 'm1');
    expect(body.html).toBe('<p>Hi</p>');
    expect(body.inline).toEqual([
      { blobId: 'b-logo', type: 'image/png', size: 10, cid: 'logo@x', name: null },
      { blobId: 'b-sig', type: 'image/gif', size: 5, cid: 'sig@x', name: 'sig.gif' },
      { blobId: 'b-sig2', type: 'image/gif', size: 0, cid: 'sig@x', name: null },
      { blobId: 'b-empty', type: 'image/png', size: 0, cid: '', name: null },
    ]);
    // Fetched once per visit.
    server.email = null;
    expect(await loadBody('a1', 'm1')).toBe(body);
    await expect(loadBody('a1', 'm2')).rejects.toThrow('gone');
  });

  it('leaves the body as it is when every attachment is listed already', async () => {
    server.email = {
      id: 'm3',
      bodyValues: { text: { value: 'Hi' } },
      htmlBody: [{ partId: 'text', type: 'text/plain' }],
      textBody: [{ partId: 'text', type: 'text/plain' }],
      attachments: [{ blobId: 'b-doc', type: 'application/pdf', name: 'doc.pdf' }],
    };
    const body = await loadBody('a1', 'm3');
    expect(body).toEqual({ html: '<div class="aird-plain">Hi<br></div>', text: 'Hi', rich: false, truncated: false, inline: [] });
  });
});
