// The composer: a rich-text editor (what you see is what is sent), Enter to
// send (and the old switch), the format bar, pastes from Excel, replies,
// edits, @people in groups and drops.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasIcon } from '@kit/icons';
import { writeRaw } from '@lib/storage';
import { dragGesture } from '@shell';
import { activeId, me } from '../data/store';
import type { Conversation } from '../data/types';
import { Composer, type ComposerTarget } from './Composer';
import { composerFor } from './composer-state';

interface Commands {
  focus: (where?: string) => boolean;
  insertContent: (content: string | { type: string; text: string }) => boolean;
  selectAll: () => boolean;
  setTextSelection: (range: { from: number; to: number }) => boolean;
}
type EditorDom = HTMLElement & { editor?: { commands: Commands; getHTML: () => string; isActive: (name: string) => boolean } };

function target(key: string, group: Conversation | null = null): ComposerTarget & { send: ReturnType<typeof vi.fn>; edit: ReturnType<typeof vi.fn> } {
  return {
    key,
    label: 'Message Ben',
    convId: key,
    group,
    restoreText: false,
    send: vi.fn(() => Promise.resolve()),
    sendGif: vi.fn(() => Promise.resolve()),
    edit: vi.fn(() => Promise.resolve()),
    typing: vi.fn(),
  };
}

/** The rich editor, once it has loaded. */
async function editor(): Promise<EditorDom & { editor: NonNullable<EditorDom['editor']> }> {
  return waitFor(
    () => {
      const dom = document.querySelector<EditorDom>('.chat-editor');
      if (!dom?.editor) throw new Error('the editor is loading');
      return dom as EditorDom & { editor: NonNullable<EditorDom['editor']> };
    },
    { timeout: 10_000 },
  );
}

async function typeText(text: string): Promise<EditorDom & { editor: NonNullable<EditorDom['editor']> }> {
  const dom = await editor();
  dom.editor.commands.focus('end');
  dom.editor.commands.insertContent({ type: 'text', text });
  return dom;
}

function sent(t1: { send: ReturnType<typeof vi.fn> }, call = 0): string {
  return (t1.send.mock.calls[call]?.[0] as { body: string }).body;
}

function clipboard(data: Readonly<Record<string, string>>, files: readonly File[] = []): DataTransfer {
  return { getData: (type: string) => data[type] ?? '', files, types: Object.keys(data), items: [] } as unknown as DataTransfer;
}

function paste(dom: HTMLElement, data: DataTransfer): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: data });
  dom.dispatchEvent(event);
}

const EXCEL =
  '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><style><!--table {mso-displayed-decimal-separator:"\\.";} .xl65 {font-weight:700; color:red; mso-number-format:General;} .xl66 {font-style:italic;}--></style></head>' +
  '<body><table border=0 cellpadding=0 cellspacing=0 width=128><col width=64 span=2><tr height=20><td height=20 class=xl65 width=64>Item</td><td class=xl65 width=64>Qty</td></tr>' +
  '<tr height=20><td height=20 class=xl66>Tea</td><td align=right>2</td></tr></table></body></html>';

function team(): Conversation {
  return {
    id: 'g1',
    kind: 'group',
    title: 'Team',
    peer_username: '',
    peer_display_name: '',
    members: [
      { username: 'ana', display_name: 'Ana', accepted: 1 },
      { username: 'ben', display_name: 'Ben', accepted: 1 },
      { username: 'bea', display_name: 'Bea', accepted: 1 },
    ],
    request: null,
    muted: false,
    updated_at: '',
    unread: 0,
    last_preview: '',
    last_type: null,
    last_e2e: null,
    avatar_url: '',
  } as unknown as Conversation;
}

describe('Composer', () => {
  afterEach(() => {
    writeRaw('aird-chat-enter-to-send', null, 'local');
  });

  it("shows the field's new name once it changes (a group's title opened): label and placeholder", { timeout: 15_000 }, async () => {
    const first = target('k-relabel');
    const view = render(<Composer target={first} />);
    const dom = await editor();
    const shown = () => dom.querySelector('[data-placeholder]')?.getAttribute('data-placeholder');
    expect(shown()).toBe('Message Ben');
    view.rerender(<Composer target={{ ...first, label: 'Message Q3 planning' }} />);
    await waitFor(() => expect(dom.getAttribute('aria-label')).toBe('Message Q3 planning'));
    // Staging round 2: the label followed, the placeholder kept the members' names.
    expect(shown()).toBe('Message Q3 planning');
  });

  it('sends on Enter; Shift+Enter adds a line; plain text goes as typed, asterisks included', { timeout: 15_000 }, async () => {
    const t1 = target('k1');
    render(<Composer target={t1} />);
    const dom = await typeText('hi **there** & <you>');
    fireEvent.keyDown(dom, { key: 'Enter', shiftKey: true });
    expect(t1.send).not.toHaveBeenCalled();
    dom.editor.commands.insertContent('next');
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(t1.send).toHaveBeenCalledTimes(1);
    expect(sent(t1)).toBe('hi **there** & <you>\nnext');
    expect(composerFor('k1').text.value).toBe('');
    expect(dom.textContent).toBe('');
  });

  it("honours 'aird-chat-enter-to-send'='0': Enter is a new line, Ctrl+Enter sends", { timeout: 15_000 }, async () => {
    writeRaw('aird-chat-enter-to-send', '0', 'local');
    const t2 = target('k2');
    render(<Composer target={t2} />);
    const dom = await typeText('a < b & c');
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(t2.send).not.toHaveBeenCalled();
    fireEvent.keyDown(dom, { key: 'Enter', ctrlKey: true });
    expect(sent(t2)).toBe('a < b & c');
  });

  it('formats like a word processor: Ctrl+B, Ctrl+I, Ctrl+U, Ctrl+Shift+X', { timeout: 15_000 }, async () => {
    const t3 = target('k3');
    render(<Composer target={t3} />);
    const dom = await typeText('bold');
    dom.editor.commands.selectAll();
    fireEvent.keyDown(dom, { key: 'b', ctrlKey: true });
    expect(dom.querySelector('strong')?.textContent).toBe('bold');
    expect(dom.textContent).toBe('bold');
    expect(composerFor('k3').text.value).toBe('<strong>bold</strong>');
    fireEvent.keyDown(dom, { key: 'i', ctrlKey: true });
    fireEvent.keyDown(dom, { key: 'u', ctrlKey: true });
    fireEvent.keyDown(dom, { key: 'X', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(sent(t3)).toBe('<strong><em><u><s>bold</s></u></em></strong>');
  });

  it('opens the format bar from Aa: pressed buttons follow the selection, lists, links and tables', { timeout: 15_000 }, async () => {
    const t4 = target('k3b');
    render(<Composer target={t4} />);
    const dom = await editor();
    for (const icon of ['bold', 'italic', 'underline', 'strikethrough', 'list', 'list-ordered', 'code', 'table', 'a-large-small', 'gif']) expect(hasIcon(icon)).toBe(true);
    expect(screen.queryByRole('toolbar', { name: 'Text formatting' })).toBeNull();
    const toggle = screen.getAllByRole('button', { name: 'Formatting' })[0]!;
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const bar = await screen.findByRole('toolbar', { name: 'Text formatting' });
    const italic = screen.getByRole('button', { name: 'Italic' });
    expect(bar.contains(italic)).toBe(true);
    expect(italic.getAttribute('aria-pressed')).toBe('false');
    dom.editor.commands.focus('end');
    fireEvent.mouseDown(italic);
    fireEvent.click(italic);
    dom.editor.commands.insertContent('it');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Italic' }).getAttribute('aria-pressed')).toBe('true'));
    expect(composerFor('k3b').text.value).toBe('<em>it</em>');
    fireEvent.click(screen.getByRole('button', { name: 'Italic' }));
    dom.editor.commands.insertContent(' plain');
    expect(composerFor('k3b').text.value).toBe('<em>it</em> plain');
    // A bulleted list: Enter makes the next item rather than sending.
    fireEvent.click(screen.getByRole('button', { name: 'Bulleted list' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bulleted list' }).getAttribute('aria-pressed')).toBe('true'));
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(t4.send).not.toHaveBeenCalled();
    dom.editor.commands.insertContent('second');
    expect(composerFor('k3b').text.value).toBe('<ul><li><em>it</em> plain</li><li>second</li></ul>');
    // Enter on an empty item leaves the list; Enter then sends.
    fireEvent.keyDown(dom, { key: 'Enter' });
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(t4.send).not.toHaveBeenCalled();
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(sent(t4)).toBe('<ul><li><em>it</em> plain</li><li>second</li></ul>');
    // A table, with its row and column tools while the caret is in it.
    fireEvent.click(screen.getByRole('button', { name: 'Insert table' }));
    await screen.findByRole('button', { name: 'Add row' });
    dom.editor.commands.insertContent('Head');
    fireEvent.click(screen.getByRole('button', { name: 'Add column' }));
    expect(composerFor('k3b').text.value).toMatch(/^<table><thead><tr><th>Head<\/th><th><\/th><th><\/th><th><\/th><\/tr><\/thead><tbody>(<tr>(<td><\/td>){4}<\/tr>){2}<\/tbody><\/table>$/);
    fireEvent.click(screen.getByRole('button', { name: 'Delete table' }));
    expect(composerFor('k3b').text.value).toBe('');
    fireEvent.click(toggle);
    expect(screen.queryByRole('toolbar', { name: 'Text formatting' })).toBeNull();
  });

  it('pastes an Excel copy as a table, bold and italic kept, not as its picture', { timeout: 15_000 }, async () => {
    const t5 = target('k-paste');
    render(<Composer target={t5} />);
    const dom = await editor();
    dom.editor.commands.focus('end');
    const picture = new File(['x'], 'image.png', { type: 'image/png' });
    paste(dom, clipboard({ 'text/html': EXCEL, 'text/plain': 'Item\tQty\nTea\t2\n' }, [picture]));
    expect(composerFor('k-paste').files.value).toEqual([]);
    const body = composerFor('k-paste').text.value;
    expect(body).toContain('<table>');
    expect(body).toContain('<strong>Item</strong>');
    expect(body).toContain('<em>Tea</em>');
    expect(body).toContain('<td>2</td>');
    expect(body).not.toMatch(/style|class|color/);
    // Plain text stays plain; pictures on their own are attachments.
    composerFor('k-paste').text.value = '';
    await waitFor(() => expect(dom.textContent).toBe(''));
    paste(dom, clipboard({ 'text/plain': 'line one\nline *two*' }));
    expect(composerFor('k-paste').text.value).toBe('line one\nline *two*');
    paste(dom, clipboard({}, [picture]));
    await waitFor(() => expect(composerFor('k-paste').files.value).toHaveLength(1));
  });

  it('shows the reply being written and Escape drops it', { timeout: 15_000 }, async () => {
    composerFor('k4').reply.value = { id: 'm1', quote: 'see you' };
    render(<Composer target={target('k4')} />);
    expect(screen.getByText('see you')).toBeTruthy();
    fireEvent.keyDown(await editor(), { key: 'Escape' });
    expect(composerFor('k4').reply.value).toBeNull();
  });

  it('keeps what is typed before the editor loads, then edits a sent message as formatted text', { timeout: 15_000 }, async () => {
    const t5 = target('k5');
    render(<Composer target={t5} />);
    // The plain box takes typing until the editor is there.
    const early = screen.getByRole('textbox', { name: 'Message Ben' });
    fireEvent.input(early, { target: { value: 'early' } });
    const dom = await editor();
    expect(dom.textContent).toBe('early');
    expect(composerFor('k5').text.value).toBe('early');
    composerFor('k5').editing.value = { id: 'm9', original: '<em>old</em> text' };
    composerFor('k5').text.value = '<em>old</em> text';
    await waitFor(() => expect(dom.querySelector('em')?.textContent).toBe('old'));
    dom.editor.commands.focus('end');
    dom.editor.commands.insertContent(' more');
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(t5.edit).toHaveBeenCalledWith('m9', '<em>old</em> text more');
  });

  it('suggests group members after @ and picks with the keyboard', { timeout: 15_000 }, async () => {
    me.value = 'ana';
    const group = {
      id: 'g1',
      kind: 'group',
      title: 'Team',
      peer_username: '',
      peer_display_name: '',
      members: [
        { username: 'ana', display_name: 'Ana', accepted: 1 },
        { username: 'ben', display_name: 'Ben', accepted: 1 },
        { username: 'bea', display_name: 'Bea', accepted: 1 },
      ],
      request: null,
      muted: false,
      updated_at: '',
      unread: 0,
      last_preview: '',
      last_type: null,
      last_e2e: null,
      avatar_url: '',
    } as unknown as Conversation;
    const t6 = target('k6', group);
    render(<Composer target={t6} />);
    const dom = await typeText('hi @be');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['BBen@ben', 'BBea@bea']);
    fireEvent.keyDown(dom, { key: 'ArrowDown' });
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(composerFor('k6').text.value).toBe('hi @bea ');
    expect(dom.textContent).toBe('hi @bea ');
    expect(t6.send).not.toHaveBeenCalled();
  });

  it('drops a list or a chat into this conversation, not the focused one', { timeout: 15_000 }, async () => {
    activeId.value = 'other';
    composerFor('other').text.value = '';
    composerFor('tile').text.value = '';
    render(<Composer target={target('tile')} />);
    const dom = await editor();
    const composer = dom.closest('.chat-composer');
    expect(composer).toBeTruthy();
    dragGesture.value = { kind: 'section', section: 'lists', tileId: null };
    fireEvent.drop(composer!);
    expect(composerFor('tile').text.value).toBe('');
    dragGesture.value = { kind: 'list', id: '1', slug: 'groceries', title: 'Groceries' };
    fireEvent.drop(composer!);
    // The list sign is '$$' now (the server still reads old '#list:' tokens).
    expect(composerFor('tile').text.value).toBe('$$groceries ');
    expect(composerFor('other').text.value).toBe('');
    dragGesture.value = { kind: 'chat', id: 'other', title: 'Ops', quote: 'Ship it' };
    fireEvent.drop(composer!);
    expect(composerFor('tile').text.value).toContain('> Ship it');
    expect(composerFor('tile').text.value).toContain('Ops');
    expect(activeId.value).toBe('other');
    dragGesture.value = null;
    activeId.value = '';
  });

  it('offers @everyone in a group; Enter after a bare @ still sends; Escape keeps the text', { timeout: 15_000 }, async () => {
    me.value = 'ana';
    const t7 = target('k7', team());
    render(<Composer target={t7} />);
    // A bare sign shows the people here, but Enter isn't taken from sending until you choose with the arrows.
    const dom = await typeText('see you @');
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Ben'), expect.stringContaining('Everyone')]));
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(sent(t7)).toBe('see you @');
    // Typing a name picks on Enter; Escape keeps what was typed and closes the list.
    await typeText('@ev');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining('Everyone')]);
    fireEvent.keyDown(dom, { key: 'Escape' });
    await waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));
    expect(composerFor('k7').text.value).toBe('@ev');
    // That word stays closed; the next one opens again.
    dom.editor.commands.insertContent('e');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    dom.editor.commands.insertContent(' @eve');
    expect(await screen.findAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(composerFor('k7').text.value).toBe('@eve @everyone ');
  });

  it('explains the signs from ⓘ, and a pressed sign is typed into the message', { timeout: 15_000 }, async () => {
    me.value = 'ana';
    const t9 = target('k9', team());
    render(<Composer target={t9} />);
    await editor();
    fireEvent.click(screen.getByRole('button', { name: 'Signs and references' }));
    expect(await screen.findByRole('dialog', { name: 'Point at anything' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Type @ for Everyone here' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Type # for Tag' }));
    await waitFor(() => expect(composerFor('k9').text.value).toBe('#'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Point at anything' })).toBeNull());
  });

  it('offers no @everyone in a direct chat, and nothing to pick inside code', { timeout: 15_000 }, async () => {
    me.value = 'ana';
    const t8 = target('k8');
    render(<Composer target={t8} />);
    const dom = await typeText('`@ev');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    dom.editor.commands.selectAll();
    dom.editor.commands.insertContent('@ev');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryAllByRole('option').map((o) => o.textContent)).not.toEqual(expect.arrayContaining([expect.stringContaining('Everyone')]));
  });
});
