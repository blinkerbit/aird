// Writing a message: a rich-text editor (TipTap, loaded when the composer
// opens; a plain text box takes the typing until then). What you see is what
// is sent: bold, italic, underline, strikethrough, code, links, lists and
// tables from the keyboard (Ctrl/Cmd+B, I, U, Shift+X, K, E) or the format bar
// ("Aa"); no Markdown, so * and ** stay text. Excel, Word and Google Sheets
// copies paste as tables. Enter sends (old switch 'aird-chat-enter-to-send'='0'
// turns it off), except in a list or a table. Replies, edits, references
// (@people, @@groups, #tags, $$lists, %%polls, //meetings, >>mail, !!events,
// ~/files: composer/refs.tsx), file paths, emoji, GIFs, files, server files,
// voice, paste and drop. One composer serves chats and Secure Chat.
import { signal, useSignal, type Signal } from '@preact/signals';
import type { TargetedClipboardEvent, TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import type { IconName } from '@contracts/ui';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Popover } from '@kit/popover';
import { toast } from '@kit/toast';
import type { RefAccessAnswer, RefKind } from '@contracts/refs';
import { tokenText } from '@lib/refs/parse';
import { chatRefText, dragGesture, t, useMe } from '@shell';
import { readRaw } from '@lib/storage';
import { quickList, quickMeet, quickPoll } from '../data/collab';
import { bodyText, isFormatted } from '../data/format';
import type { SharedPath } from '../data/share';
import { conversation, me } from '../data/store';
import type { Conversation, KlipyItem } from '../data/types';
import {
  composerFor,
  isUploading,
  stageFiles,
  stagePaths,
  trackUpload,
  untrackUpload,
  type ComposerState,
  type EditTarget,
  type ReplyTarget,
} from './composer-state';
import { pastedFiles, pasteKind } from './composer/clipboard';
import type { ChatEditor, ChatFormats, ChatMark, ChatTableAction } from './composer/editor';
import { chatRefKinds, readTyped, useChatRefs, type ChatRefs } from './composer/refs';
import { moveActive, SuggestList, type Suggestion, type SuggestOption } from './composer/suggest';
import { joinWire } from './composer/wire';
import { registerChatIcons } from './icons';
import { quoteRuns } from './rich-text';
import { askQuickPoll } from './composer/QuickPoll';
import { completePath, EmojiPicker, FileBrowserDialog, GifPicker, looksLikePath, suggestPaths, VoiceRecorder, type PathHit } from './pickers';

registerChatIcons();

/** What was written, ready to go. */
export interface Draft {
  /** The message's text (for @mentions and references). */
  readonly text: string;
  /** The wire body: plain text, or the chat HTML subset when formatted. */
  readonly body: string;
  readonly files: readonly File[];
  readonly paths: readonly SharedPath[];
  readonly reply: ReplyTarget | null;
  readonly voice: boolean;
  /** Answers to "Give people here access?" and "Let people here see it?", acted on when it's sent (data/access.ts). */
  readonly answers?: ReadonlyMap<string, RefAccessAnswer>;
}

/** Where the composer delivers: a conversation or a Secure Chat room. */
export interface ComposerTarget {
  readonly key: string;
  readonly label: string;
  /** Conversation id: enables server files, lists/polls/meetings. */
  readonly convId: string | null;
  /** A group conversation, for @mentions. */
  readonly group: Conversation | null;
  /** Put the text back when a plain text send fails (chats show Retry on the bubble instead). */
  readonly restoreText: boolean;
  readonly send: (draft: Draft, signal: AbortSignal) => Promise<void>;
  readonly sendGif: (item: KlipyItem, reply: ReplyTarget | null) => Promise<void>;
  readonly edit: (id: string, body: string, answers?: ReadonlyMap<string, RefAccessAnswer>) => Promise<void>;
  readonly typing: () => void;
}

/** The format bar stays open or closed across conversations, like Teams. */
const formatBarOpen = signal(false);

type EditorRef = { current: ChatEditor | null };
type PlainRef = { current: HTMLTextAreaElement | null };

function enterSends(): boolean {
  return readRaw('aird-chat-enter-to-send', 'local') !== '0';
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t('chat.composer.failed');
}

function takeDraft(state: ComposerState, voice: File | null, answers?: ReadonlyMap<string, RefAccessAnswer>): Draft | null {
  const typed = state.text.value.trim() ? state.text.value : '';
  const body = voice ? '' : typed;
  const files = voice ? [voice] : state.files.value;
  const paths = voice ? [] : state.paths.value;
  if (!body && !files.length && !paths.length) return null;
  const draft: Draft = {
    text: body ? bodyText(body) : '',
    body,
    files,
    paths,
    reply: state.reply.value,
    voice: voice !== null,
    ...(answers?.size && body ? { answers } : {}),
  };
  if (!voice) {
    state.text.value = '';
    state.files.value = [];
    state.paths.value = [];
  }
  state.reply.value = null;
  return draft;
}

function restoreDraft(state: ComposerState, draft: Draft): void {
  if (draft.body) state.text.value = joinWire(draft.body, state.text.value);
  if (!draft.voice) {
    state.files.value = [...draft.files, ...state.files.value];
    state.paths.value = [...draft.paths, ...state.paths.value];
  }
  state.reply.value ??= draft.reply;
}

/** Text at the caret: in the editor, or in the plain box while the editor loads. */
function insertAtCaret(editor: EditorRef, plain: PlainRef, state: ComposerState, text: string): void {
  const ed = editor.current;
  if (ed) {
    ed.insertText(text);
    return;
  }
  const el = plain.current;
  const value = isFormatted(state.text.value) ? bodyText(state.text.value) : state.text.value;
  const start = el ? el.selectionStart : value.length;
  const end = el ? el.selectionEnd : value.length;
  state.text.value = value.slice(0, start) + text + value.slice(end);
  if (!el) return;
  el.focus();
  requestAnimationFrame(() => el.setSelectionRange(start + text.length, start + text.length));
}

async function addLink(editor: EditorRef): Promise<void> {
  const ed = editor.current;
  if (!ed) return;
  if (ed.formats().link) {
    ed.link(null);
    return;
  }
  const url = await promptDialog({
    title: t('chat.composer.linkTitle'),
    label: t('chat.composer.linkUrl'),
    placeholder: 'https://',
    confirmLabel: t('chat.composer.linkAdd'),
    validate: (value) => (/^(?:https?:\/\/|mailto:)\S+$/i.test(value.trim()) ? null : t('chat.composer.linkInvalid')),
  });
  if (url) ed.link(url.trim());
  else ed.focus();
}

interface SuggestApi {
  readonly suggestion: Signal<Suggestion | null>;
  readonly refresh: () => void;
  readonly onKey: (event: KeyboardEvent) => boolean;
  readonly pick: (index: number) => void;
  readonly close: () => void;
}

function pathOptions(hits: readonly PathHit[]): SuggestOption[] {
  return hits.map((hit) => ({ id: hit.rel, label: hit.isDir ? `${hit.name}/` : hit.name, icon: hit.isDir ? 'folder' : 'file' }));
}

function folderPrefix(word: string): string {
  return word.slice(0, word.lastIndexOf('/') + 1);
}

/** File path suggestions ('docs/re…'); references have their own (composer/refs.tsx). */
function useSuggestions(target: ComposerTarget, editor: EditorRef, refKinds: readonly RefKind[]): SuggestApi {
  const suggestion = useSignal<Suggestion | null>(null);
  const hits = useRef<readonly PathHit[]>([]);
  const suppressed = useRef('');
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabStep = useRef(0);

  const close = (): void => {
    pending.current?.abort();
    if (timer.current) clearTimeout(timer.current);
    suggestion.value = null;
  };

  const later = (delay: number, run: (signal: AbortSignal) => Promise<void>): void => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      run(controller.signal).catch(() => undefined);
    }, delay);
  };

  const replace = (start: number, end: number, insert: string): void => {
    editor.current?.replace(start, end, insert);
  };

  const showPaths = (w: { start: number; end: number; word: string }): void => {
    later(40, async (signal) => {
      const found = await suggestPaths(w.word, signal);
      if (signal.aborted) return;
      hits.current = found;
      suggestion.value = { kind: 'path', ...w, options: pathOptions(found), active: 0, note: t('chat.composer.noFiles') };
    });
  };

  const refresh = (): void => {
    const w = editor.current?.word() ?? null;
    if (!w?.word || w.word === suppressed.current) {
      close();
      return;
    }
    const now = suggestion.peek();
    // The caret moved inside the same word: nothing new to look up.
    if (now && now.word === w.word && now.start === w.start) return;
    tabStep.current = 0;
    // A reference being typed ('//standup', '~/docs', '$$list/line') isn't a path.
    if (readTyped(editor.current, refKinds)) close();
    else if (target.convId && looksLikePath(w.word)) showPaths(w);
    else close();
  };

  const pickPath = (s: Suggestion, index: number): void => {
    const hit = hits.current[index];
    if (!hit) return;
    stagePaths(target.key, [{ path: hit.rel, isDir: hit.isDir }]);
    close();
    replace(s.start, s.end, folderPrefix(s.word));
  };

  const pick = (index: number): void => {
    const s = suggestion.value;
    const option = s?.options[index];
    if (!s || !option) return;
    try {
      if (s.kind === 'path') pickPath(s, index);
    } catch (error) {
      toast({ message: errorText(error), tone: 'error' });
    }
  };

  const tabComplete = async (s: Suggestion, step: number): Promise<void> => {
    tabStep.current += step;
    const result = await completePath(s.word, tabStep.current);
    if (result.hit && !result.hit.isDir) {
      stagePaths(target.key, [{ path: result.hit.rel, isDir: false }]);
      close();
      replace(s.start, s.end, folderPrefix(s.word));
      return;
    }
    replace(s.start, s.end, result.text);
    requestAnimationFrame(refresh);
  };

  const onKey = (event: KeyboardEvent): boolean => {
    const s = suggestion.value;
    if (!s) return false;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && s.options.length) {
      suggestion.value = moveActive(s, event.key === 'ArrowDown' ? 1 : -1);
      return true;
    }
    if (event.key === 'Escape') {
      suppressed.current = s.word;
      close();
      return true;
    }
    if (event.key === 'Tab' && s.kind === 'path') {
      void tabComplete(s, event.shiftKey ? -1 : 1);
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && s.options.length) {
      pick(s.active);
      return true;
    }
    return false;
  };

  return { suggestion, refresh, onKey, pick, close };
}

function FileChip({ file, onRemove }: Readonly<{ file: File; onRemove: () => void }>) {
  const preview = useSignal('');
  useEffect(() => {
    if (!file.type.startsWith('image/')) return undefined;
    const url = URL.createObjectURL(file);
    preview.value = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <li class="chat-chip" title={file.name}>
      {preview.value ? <img src={preview.value} alt="" class="chat-chip-thumb" /> : <Icon name="file" size={14} />}
      <span class="chat-chip-name">{file.name}</span>
      <IconButton icon="x" label={t('chat.composer.remove', { name: file.name })} size="xs" variant="ghost" onClick={onRemove} />
    </li>
  );
}

function Pending({ state }: Readonly<{ state: ComposerState }>) {
  const files = state.files.value;
  const paths = state.paths.value;
  if (!files.length && !paths.length) return null;
  return (
    <ul class="chat-pending" aria-label={t('chat.composer.pending')}>
      {files.map((file, index) => (
        <FileChip key={`${file.name}:${file.size}:${file.lastModified}`} file={file} onRemove={() => (state.files.value = state.files.value.filter((_f, at) => at !== index))} />
      ))}
      {paths.map((entry) => {
        const name = entry.path.split('/').pop() ?? entry.path;
        return (
          <li key={entry.path} class={`chat-chip ${entry.isDir ? 'chat-chip-folder' : ''}`} title={`/${entry.path}${entry.isDir ? '/' : ''}`}>
            <Icon name={entry.isDir ? 'folder' : 'file'} size={14} />
            <span class="chat-chip-name">{entry.isDir ? `${name}/` : name}</span>
            <IconButton icon="x" label={t('chat.composer.remove', { name })} size="xs" variant="ghost" onClick={() => (state.paths.value = state.paths.value.filter((p) => p.path !== entry.path))} />
          </li>
        );
      })}
    </ul>
  );
}

function ContextBar({ state, onCancelEdit }: Readonly<{ state: ComposerState; onCancelEdit: () => void }>) {
  const editing = state.editing.value;
  const reply = state.reply.value;
  if (editing) {
    return (
      <div class="chat-contextbar">
        <Icon name="pencil" size={14} />
        <span class="chat-contextbar-text">{t('chat.composer.editing')}</span>
        <IconButton icon="x" label={t('chat.composer.cancelEdit')} size="xs" variant="ghost" onClick={onCancelEdit} />
      </div>
    );
  }
  if (!reply) return null;
  return (
    <div class="chat-contextbar">
      <Icon name="reply" size={14} />
      <span class="chat-contextbar-text">
        {t('chat.composer.replyingTo')} <q>{quoteRuns(reply.quote, me.value)}</q>
      </span>
      <IconButton icon="x" label={t('chat.composer.cancelReply')} size="xs" variant="ghost" onClick={() => (state.reply.value = null)} />
    </div>
  );
}

type Panel = 'emoji' | 'gif' | null;

/**
 * Enter sends (Ctrl/Cmd+Enter when the old 'aird-chat-enter-to-send' switch is
 * off); Ctrl/Cmd+Enter always sends.
 */
function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.altKey) return false;
  return event.ctrlKey || event.metaKey || enterSends();
}

type Tool = 'files' | 'browse' | 'gif' | 'voice' | 'meet' | 'list' | 'poll' | 'signs';

function keepSelection(event: { preventDefault(): void }): void {
  event.preventDefault();
}

interface FormatButton {
  readonly id: string;
  readonly icon: IconName;
  readonly label: string;
  readonly shortcut?: string;
  readonly on?: boolean;
  readonly run: () => void;
}

function formatGroups(ed: ChatEditor, on: ChatFormats, onLink: () => void): FormatButton[][] {
  const mark = (id: ChatMark, icon: IconName, label: `${string}.${string}`, shortcut: string): FormatButton => ({ id, icon, label: t(label), shortcut, on: on[id], run: () => ed.toggle(id) });
  const table = (id: ChatTableAction, icon: IconName, label: `${string}.${string}`): FormatButton => ({ id, icon, label: t(label), run: () => ed.tableAction(id) });
  const groups: FormatButton[][] = [
    [
      mark('bold', 'bold', 'chat.composer.bold', 'Mod+B'),
      mark('italic', 'italic', 'chat.composer.italic', 'Mod+I'),
      mark('underline', 'underline', 'chat.composer.underline', 'Mod+U'),
      mark('strike', 'strikethrough', 'chat.composer.strike', 'Mod+Shift+X'),
    ],
    [
      { id: 'bullet', icon: 'list', label: t('chat.composer.bulletList'), shortcut: 'Mod+Shift+8', on: on.bullet, run: () => ed.list('bullet') },
      { id: 'ordered', icon: 'list-ordered', label: t('chat.composer.numberedList'), shortcut: 'Mod+Shift+7', on: on.ordered, run: () => ed.list('ordered') },
    ],
    [
      { id: 'link', icon: 'link', label: on.link ? t('chat.composer.unlink') : t('chat.composer.link'), shortcut: 'Mod+K', on: on.link, run: onLink },
      mark('code', 'code', 'chat.composer.code', 'Mod+E'),
      { id: 'table', icon: 'table', label: t('chat.composer.table'), on: on.table, run: () => (on.table ? undefined : ed.table()) },
    ],
  ];
  if (on.table) {
    groups.push([
      table('addRowAfter', 'between-horizontal-end', 'chat.composer.addRow'),
      table('addColumnAfter', 'between-vertical-end', 'chat.composer.addColumn'),
      table('deleteTable', 'trash-2', 'chat.composer.deleteTable'),
    ]);
  }
  return groups;
}

/** Teams-style formatting row above the field; buttons keep the editor's selection. */
function FormatBar({ editor, formats, onLink }: Readonly<{ editor: ChatEditor | null; formats: ChatFormats; onLink: () => void }>) {
  if (!editor) return null;
  return (
    <div class="chat-format-bar" role="toolbar" aria-label={t('chat.composer.formatBar')}>
      {formatGroups(editor, formats, onLink).map((group, at) => (
        <div key={at} class="chat-format-group">
          {group.map((button) => (
            <IconButton
              key={button.id}
              icon={button.icon}
              label={button.label}
              {...(button.shortcut ? { shortcut: button.shortcut } : {})}
              size="sm"
              variant="ghost"
              {...(button.on === undefined ? {} : { pressed: button.on })}
              onMouseDown={keepSelection}
              onClick={button.run}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function FormatToggle() {
  const open = formatBarOpen.value;
  return <IconButton icon="a-large-small" label={t('chat.composer.format')} size="sm" variant="ghost" pressed={open} aria-expanded={open} onMouseDown={keepSelection} onClick={() => (formatBarOpen.value = !open)} />;
}

function DesktopTools({
  target,
  canList,
  canPoll,
  canMeet,
  canSigns,
  gifOpen,
  onTool,
  onGif,
}: Readonly<{ target: ComposerTarget; canList: boolean; canPoll: boolean; canMeet: boolean; canSigns: boolean; gifOpen: boolean; onTool: (what: Tool) => void; onGif: () => void }>) {
  return (
    <div class="chat-composer-tools" role="toolbar" aria-label={t('chat.composer.tools')}>
      <FormatToggle />
      <IconButton icon="paperclip" label={t('chat.composer.upload')} size="sm" variant="ghost" onClick={() => onTool('files')} />
      {target.convId ? <IconButton icon="folder" label={t('chat.composer.browse')} size="sm" variant="ghost" onClick={() => onTool('browse')} /> : null}
      <IconButton icon="gif" label={t('chat.composer.gif')} size="sm" variant="ghost" pressed={gifOpen} onClick={onGif} />
      {canList ? <IconButton icon="list-checks" label={t('chat.composer.quickList')} size="sm" variant="ghost" onClick={() => onTool('list')} /> : null}
      {canPoll ? <IconButton icon="vote" label={t('chat.composer.quickPoll')} size="sm" variant="ghost" onClick={() => onTool('poll')} /> : null}
      {canMeet ? <IconButton icon="video" label={t('chat.composer.quickMeet')} size="sm" variant="ghost" onClick={() => onTool('meet')} /> : null}
      {canSigns ? <IconButton icon="info" label={t('core.refs.guide.open')} size="sm" variant="ghost" class="chat-signs-guide" onClick={() => onTool('signs')} /> : null}
    </div>
  );
}

function SendButton({ ready, editing, onSend, onVoice }: Readonly<{ ready: boolean; editing: boolean; onSend: () => void; onVoice: () => void }>) {
  if (editing) return <IconButton icon="check" label={t('chat.composer.saveEdit')} variant="primary" size="sm" onClick={onSend} />;
  if (ready) return <IconButton icon="send" label={t('chat.composer.send')} variant="primary" size="sm" onClick={onSend} />;
  return <IconButton icon="mic" label={t('chat.composer.voice')} size="sm" variant="ghost" onClick={onVoice} />;
}

function PickerPanel({ panel, onEmoji, onGif, onUpload, onClose }: Readonly<{ panel: Panel; onEmoji: (emoji: string) => void; onGif: (item: KlipyItem) => void; onUpload: () => void; onClose: () => void }>) {
  if (panel === 'emoji') return <EmojiPicker onPick={onEmoji} onClose={onClose} />;
  if (panel === 'gif') return <GifPicker onPick={onGif} onUpload={onUpload} onClose={onClose} />;
  return null;
}

function toolEntries(target: ComposerTarget, open: (what: Tool) => void, flags: { readonly list: boolean; readonly poll: boolean; readonly meet: boolean; readonly signs: boolean }): MenuEntry[] {
  const entries: MenuEntry[] = [{ id: 'files', label: t('chat.composer.upload'), icon: 'paperclip', run: () => open('files') }];
  if (target.convId) entries.push({ id: 'browse', label: t('chat.composer.browse'), icon: 'folder', run: () => open('browse') });
  entries.push({ id: 'gif', label: t('chat.composer.gif'), icon: 'gif', run: () => open('gif') }, { id: 'voice', label: t('chat.composer.voice'), icon: 'mic', run: () => open('voice') });
  if (flags.list) entries.push({ id: 'list', label: t('chat.composer.quickList'), icon: 'list-checks', run: () => open('list') });
  if (flags.poll) entries.push({ id: 'poll', label: t('chat.composer.quickPoll'), icon: 'vote', run: () => open('poll') });
  if (flags.meet) entries.push({ id: 'meet', label: t('chat.composer.quickMeet'), icon: 'video', run: () => open('meet') });
  if (flags.signs) entries.push({ id: 'signs', label: t('core.refs.guide.open'), icon: 'info', run: () => open('signs') });
  return entries;
}

function sameFormats(a: ChatFormats, b: ChatFormats): boolean {
  return (Object.keys(a) as (keyof ChatFormats)[]).every((key) => a[key] === b[key]);
}

/** Files (and pictures inside pasted HTML) go to the attachments; true when the paste was taken. */
function takePastedFiles(data: DataTransfer | null, key: string, insert: (text: string) => void): boolean {
  const kind = pasteKind(data);
  if (!kind) return false;
  const plain = kind === 'inline' ? (data?.getData('text/plain') ?? '') : '';
  void pastedFiles(data).then((files) => {
    if (files?.length) stageFiles(key, files);
    if (plain.trim()) insert(plain);
  });
  return true;
}

interface Handlers {
  readonly onKey: (event: KeyboardEvent) => boolean;
  readonly onChange: () => void;
  readonly onState: () => void;
  readonly onPaste: (event: ClipboardEvent) => boolean;
  readonly onDrop: (event: DragEvent) => boolean;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
  readonly label: string;
}

/** TipTap, loaded when the composer is on screen; null (the plain box shows) until then. */
function useChatEditor(host: { readonly current: HTMLDivElement | null }, plain: PlainRef, state: ComposerState, live: boolean, editor: EditorRef, handlers: Handlers): { readonly ready: boolean; readonly lastWire: { current: string } } {
  const lastWire = useRef('');
  const [ready, setReady] = useState(false);
  const latest = useRef(handlers);
  latest.current = handlers;
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    if (!live || !host.current) return undefined;
    let gone = false;
    import('./composer/editor').then(
      ({ createChatEditor }) => {
        const element = host.current;
        if (gone || !element) return;
        const typedInto = plain.current !== null && plain.current.ownerDocument.activeElement === plain.current;
        const body = stateRef.current.text.peek();
        const made = createChatEditor({
          element,
          body,
          label: latest.current.label,
          placeholder: () => latest.current.label,
          onChange: () => latest.current.onChange(),
          onState: () => latest.current.onState(),
          onKey: (event) => latest.current.onKey(event),
          onPaste: (event) => latest.current.onPaste(event),
          onDrop: (event) => latest.current.onDrop(event),
          onFocus: () => latest.current.onFocus(),
          onBlur: () => latest.current.onBlur(),
        });
        lastWire.current = body;
        editor.current = made;
        setReady(true);
        if (typedInto) made.focus('end');
      },
      () => undefined,
    );
    return () => {
      gone = true;
      editor.current?.destroy();
      editor.current = null;
      setReady(false);
    };
  }, [live]);
  return { ready, lastWire };
}

/** Ask for a name, make the list and share it in this chat. */
async function startList(convId: string): Promise<void> {
  const title = await promptDialog({
    title: t('chat.composer.quickList'),
    label: t('chat.composer.listTitle'),
    confirmLabel: t('chat.composer.create'),
    validate: (value) => (value.trim() ? null : t('chat.composer.listNeed')),
  });
  if (title === null) return;
  try {
    await quickList(convId, title);
    toast({ message: t('chat.composer.shared'), tone: 'success' });
  } catch (error) {
    toast({ message: errorText(error), tone: 'error' });
  }
}

/** Ask for a question and choices, make the poll and share it in this chat. */
async function startPoll(convId: string): Promise<void> {
  const draft = await askQuickPoll();
  if (!draft) return;
  try {
    await quickPoll(convId, draft.question, draft.options);
    toast({ message: t('chat.composer.shared'), tone: 'success' });
  } catch (error) {
    toast({ message: errorText(error), tone: 'error' });
  }
}

/** Ctrl/⌘+K: a selection or a link at the caret is linked, as in a word processor; otherwise the picker for every kind. */
function linkOrPick(editor: EditorRef, refs: ChatRefs, canRefer: boolean): void {
  const ed = editor.current;
  if (!canRefer || !ed || ed.caretText() === null || ed.formats().link) void addLink(editor);
  else refs.openPicker();
}

/** The conversation whose people '@' suggests first (a group, or the direct chat). */
function peopleOf(target: ComposerTarget): Conversation | null {
  if (target.group) return target.group;
  return target.convId ? (conversation(target.convId) ?? null) : null;
}

/** Which suggestion list the editor controls (references first, then file paths) and its active option. */
function listAria(refs: ChatRefs, paths: Suggestion | null, pathListId: string): { controls: string; activeOption: string | undefined } {
  if (refs.open) return { controls: refs.listId, activeOption: refs.activeId };
  if (!paths) return { controls: '', activeOption: undefined };
  return { controls: pathListId, activeOption: paths.options.length ? `${pathListId}-${paths.active}` : undefined };
}

/** Which shared items this composer can start: only in a chat, and only those the person has. */
function startable(convId: string | null, plugins: Readonly<Record<string, boolean | undefined>>): { readonly list: boolean; readonly poll: boolean; readonly meet: boolean } {
  const on = (plugin: string): boolean => convId !== null && plugins[plugin] === true;
  return { list: on('lists'), poll: on('polls'), meet: on('meet') };
}

export function Composer({ target }: Readonly<{ target: ComposerTarget }>) {
  const state = composerFor(target.key);
  const host = useRef<HTMLDivElement>(null);
  const plain = useRef<HTMLTextAreaElement>(null);
  const [refOver, setRefOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const gifInput = useRef<HTMLInputElement>(null);
  const emojiAnchor = useRef<HTMLDivElement>(null);
  const panel = useSignal<Panel>(null);
  const browsing = useSignal(false);
  const recording = useSignal(false);
  const formats = useSignal<ChatFormats>({ bold: false, italic: false, underline: false, strike: false, code: false, bullet: false, ordered: false, link: false, table: false });
  const listId = useId();
  const who = useMe();
  const plugins = who?.plugins ?? {};
  const can = startable(target.convId, plugins);
  const text = state.text.value;
  const editing = state.editing.value;
  const hasContent = text.trim() !== '' || state.files.value.length > 0 || state.paths.value.length > 0;
  const editor = useRef<ChatEditor | null>(null);
  const refKinds = chatRefKinds(target.convId, plugins);
  const suggest = useSuggestions(target, editor, refKinds);
  const refs = useChatRefs({ editor, convId: target.convId, conversation: peopleOf(target), kinds: refKinds });

  const cancelEdit = (): void => {
    state.editing.value = null;
    state.text.value = '';
  };

  const saveEdit = async (edit: EditTarget): Promise<void> => {
    const value = state.text.value;
    if (!value.trim()) {
      toast({ message: t('chat.composer.editEmpty'), tone: 'warning' });
      return;
    }
    if (value === edit.original) {
      cancelEdit();
      return;
    }
    cancelEdit();
    try {
      const answers = refs.takeAnswers();
      await (answers.size ? target.edit(edit.id, value, answers) : target.edit(edit.id, value));
    } catch (error) {
      state.editing.value = edit;
      state.text.value = value;
      toast({ message: errorText(error), tone: 'error' });
    }
  };

  const submit = async (voice: File | null = null): Promise<void> => {
    if (editing && !voice) {
      await saveEdit(editing);
      return;
    }
    const withFiles = voice !== null || state.files.value.length > 0 || state.paths.value.length > 0;
    if (withFiles && isUploading(target.key)) {
      toast({ message: t('chat.composer.uploadBusy'), tone: 'warning' });
      return;
    }
    const draft = takeDraft(state, voice, voice ? undefined : refs.takeAnswers());
    if (!draft) return;
    suggest.close();
    refs.close();
    const controller = withFiles ? trackUpload(target.key) : new AbortController();
    try {
      await target.send(draft, controller.signal);
      if (controller.signal.aborted) {
        restoreDraft(state, draft);
        toast({ message: t('chat.composer.uploadStopped'), tone: 'info' });
      }
    } catch (error) {
      if (withFiles || target.restoreText) {
        restoreDraft(state, draft);
        toast({ message: errorText(error), tone: 'error' });
      }
    } finally {
      if (withFiles) untrackUpload(target.key, controller);
    }
  };

  /** Keys both boxes share: suggestions, Escape, send. True when used. */
  const commonKey = (event: KeyboardEvent): boolean => {
    if (refs.onKey(event)) return true;
    if (suggest.onKey(event)) return true;
    if (event.isComposing) return false;
    if (event.key === 'Escape' && (editing || state.reply.value)) {
      if (editing) cancelEdit();
      else state.reply.value = null;
      return true;
    }
    return false;
  };

  const onEditorKey = (event: KeyboardEvent): boolean => {
    if (commonKey(event)) return true;
    if (event.isComposing) return false;
    const ed = editor.current;
    const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
    const key = event.key.toLowerCase();
    if (mod && !event.shiftKey && key === 'k') {
      linkOrPick(editor, refs, refKinds.length > 0);
      return true;
    }
    if (mod && event.shiftKey && key === 'x') {
      ed?.toggle('strike');
      return true;
    }
    // In a list Enter makes the next item (or leaves the list from an empty one); in a table, a new line in the cell.
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && (ed?.inList() || ed?.inTable())) return false;
    if (isSendKey(event)) {
      void submit();
      return true;
    }
    return false;
  };

  const onPlainKey = (event: TargetedKeyboardEvent<HTMLTextAreaElement>): void => {
    if (commonKey(event)) {
      event.preventDefault();
    } else if (isSendKey(event)) {
      event.preventDefault();
      void submit();
    }
  };

  const insert = (value: string): void => insertAtCaret(editor, plain, state, value);

  const { ready, lastWire } = useChatEditor(host, plain, state, !recording.value, editor, {
    label: target.label,
    onKey: onEditorKey,
    onChange: () => {
      const ed = editor.current;
      if (!ed) return;
      const wire = ed.wire();
      lastWire.current = wire;
      if (wire !== state.text.peek()) state.text.value = wire;
      if (wire) target.typing();
    },
    onState: () => {
      const ed = editor.current;
      if (!ed) return;
      const next = ed.formats();
      if (!sameFormats(next, formats.peek())) formats.value = next;
      refs.refresh();
      suggest.refresh();
    },
    onPaste: (event) => {
      if (!takePastedFiles(event.clipboardData, target.key, insert)) return false;
      event.preventDefault();
      return true;
    },
    onDrop: () => {
      const gesture = dragGesture.peek();
      // A list or a chat dragged in: the composer's own drop handler writes its token.
      return gesture?.kind === 'list' || gesture?.kind === 'chat';
    },
    onFocus: () => refs.focused(true),
    onBlur: () => {
      refs.focused(false);
      setTimeout(suggest.close, 150);
    },
  });

  // What's stored changed from outside the editor (sent, an edit started, another conversation): show it.
  useEffect(() => {
    const ed = editor.current;
    // The value now, not the render's: typing may have happened since that render.
    const now = state.text.peek();
    if (!ed || now === lastWire.current) return;
    lastWire.current = now;
    ed.setWire(now);
    formats.value = ed.formats();
  }, [text, ready, state]);

  // The field's name, and the placeholder shown, follow the conversation.
  useEffect(() => {
    editor.current?.relabel(target.label);
  }, [target.label, ready]);

  // Focus when a reply or an edit starts.
  useEffect(() => {
    if (!state.reply.value && !editing) return;
    if (editor.current) editor.current.focus('end');
    else plain.current?.focus();
  }, [state.reply.value, editing]);

  const s = suggest.suggestion.value;
  const { controls, activeOption } = listAria(refs, s, listId);
  // The suggestion list belongs to the editing area.
  useEffect(() => {
    const dom = editor.current?.dom;
    if (!dom) return;
    dom.setAttribute('aria-autocomplete', 'list');
    dom.setAttribute('aria-expanded', String(controls !== ''));
    if (controls) dom.setAttribute('aria-controls', controls);
    else dom.removeAttribute('aria-controls');
    if (activeOption) dom.setAttribute('aria-activedescendant', activeOption);
    else dom.removeAttribute('aria-activedescendant');
  }, [controls, activeOption, ready]);

  const open = (what: Tool): void => {
    if (what === 'files') fileInput.current?.click();
    else if (what === 'browse') browsing.value = true;
    else if (what === 'gif') panel.value = 'gif';
    else if (what === 'voice') recording.value = true;
    else if (what === 'list' && target.convId) void startList(target.convId);
    else if (what === 'poll' && target.convId) void startPoll(target.convId);
    else if (what === 'signs') refs.openGuide();
    else void startMeet();
  };

  const startMeet = async (): Promise<void> => {
    if (!target.convId) return;
    const title = await promptDialog({ title: t('chat.composer.quickMeet'), label: t('chat.composer.meetingTitle'), confirmLabel: t('chat.composer.create') });
    if (title === null) return;
    try {
      const token = await quickMeet(target.convId, title);
      if (token) insert(`${token} `);
    } catch (error) {
      toast({ message: errorText(error), tone: 'error' });
    }
  };

  const pickGif = async (item: KlipyItem): Promise<void> => {
    panel.value = null;
    const reply = state.reply.value;
    state.reply.value = null;
    try {
      await target.sendGif(item, reply);
    } catch (error) {
      state.reply.value ??= reply;
      toast({ message: errorText(error), tone: 'error' });
    }
  };

  const focusField = (): void => {
    if (editor.current) editor.current.focus();
    else plain.current?.focus();
  };

  if (recording.value) {
    return (
      <div class="chat-composer chat-composer-voice">
        <VoiceRecorder
          onSend={async (file: File) => {
            recording.value = false;
            await submit(file);
          }}
          onCancel={() => (recording.value = false)}
        />
      </div>
    );
  }

  return (
    <div
      class="chat-composer"
      data-drop={refOver ? '' : undefined}
      onDragOver={(event) => {
        const gesture = dragGesture.value;
        if (!gesture || (gesture.kind !== 'list' && gesture.kind !== 'chat')) return;
        event.preventDefault();
        event.stopPropagation();
        setRefOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setRefOver(false);
      }}
      onDrop={(event) => {
        const gesture = dragGesture.value;
        if (!gesture || (gesture.kind !== 'list' && gesture.kind !== 'chat')) return;
        event.preventDefault();
        event.stopPropagation();
        setRefOver(false);
        if (gesture.kind === 'list') insert(`${tokenText({ kind: 'list', name: gesture.slug.toLowerCase() })} `);
        else insert(chatRefText(gesture.title, gesture.quote));
      }}
    >
      <ContextBar state={state} onCancelEdit={cancelEdit} />
      <Pending state={state} />
      <SuggestList id={listId} suggestion={suggest.suggestion} label={t('chat.composer.suggestions')} onPick={(index) => suggest.pick(index)} />
      {refs.ui}
      {formatBarOpen.value ? <FormatBar editor={ready ? editor.current : null} formats={formats.value} onLink={() => void addLink(editor)} /> : null}
      <div class="chat-composer-row" ref={emojiAnchor}>
        <span class="chat-tools-menu">
          <MenuButton entries={toolEntries(target, open, { ...can, signs: refKinds.length > 0 })} label={t('chat.composer.attachMenu')} icon="plus" variant="ghost" size="sm" />
          <FormatToggle />
        </span>
        <DesktopTools target={target} canList={can.list} canPoll={can.poll} canMeet={can.meet} canSigns={refKinds.length > 0} gifOpen={panel.value === 'gif'} onTool={open} onGif={() => (panel.value = panel.value === 'gif' ? null : 'gif')} />
        <div class="chat-input" data-ready={ready ? '' : undefined}>
          <div ref={host} class="chat-input-host" hidden={!ready} />
          {ready ? null : (
            <textarea
              ref={plain}
              class="chat-input-plain"
              rows={1}
              aria-label={target.label}
              placeholder={target.label}
              value={isFormatted(text) ? bodyText(text) : text}
              onInput={(event) => {
                state.text.value = event.currentTarget.value;
                if (event.currentTarget.value.trim()) target.typing();
              }}
              onKeyDown={onPlainKey}
              onPaste={(event: TargetedClipboardEvent<HTMLTextAreaElement>) => {
                if (takePastedFiles(event.clipboardData, target.key, insert)) event.preventDefault();
              }}
            />
          )}
        </div>
        <IconButton icon="smile" label={t('chat.composer.emoji')} size="sm" variant="ghost" pressed={panel.value === 'emoji'} onClick={() => (panel.value = panel.value === 'emoji' ? null : 'emoji')} />
        <SendButton ready={hasContent} editing={editing !== null} onSend={() => void submit()} onVoice={() => open('voice')} />
      </div>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = '';
          if (files.length) stageFiles(target.key, files);
          focusField();
        }}
      />
      <input
        ref={gifInput}
        type="file"
        accept="image/gif,.gif"
        hidden
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = '';
          if (files.length) stageFiles(target.key, files);
          focusField();
        }}
      />
      <Popover anchor={emojiAnchor.current} open={panel.value !== null} onClose={() => (panel.value = null)} placement="top-end" role="dialog" label={panel.value === 'gif' ? t('chat.composer.gif') : t('chat.composer.emoji')} focus>
        <PickerPanel
          panel={panel.value}
          onEmoji={insert}
          onGif={(item) => void pickGif(item)}
          onUpload={() => {
            // A GIF file of your own: staged like any upload (all-GIF messages are stored as GIFs).
            panel.value = null;
            gifInput.current?.click();
          }}
          onClose={() => (panel.value = null)}
        />
      </Popover>
      {browsing.value ? (
        <FileBrowserDialog
          open
          title={t('chat.composer.browseTitle')}
          onClose={() => (browsing.value = false)}
          onPick={(entries: readonly SharedPath[]) => {
            browsing.value = false;
            stagePaths(target.key, entries);
            focusField();
          }}
        />
      ) : null}
    </div>
  );
}
