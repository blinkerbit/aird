// Writing a message: a text area with Markdown marks (**bold**, *italic*,
// `code`, [label](url)) turned into the old HTML subset on send, Enter to send
// (old switch 'aird-chat-enter-to-send'='0' turns it off), replies and edits,
// @people, lists/polls/meetings, file paths, emoji, GIFs, files, server
// files, voice, paste and drop. One composer serves chats and Secure Chat.
import { useSignal, type Signal } from '@preact/signals';
import type { TargetedClipboardEvent, TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import type { IconName } from '@contracts/ui';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Popover } from '@kit/popover';
import { toast } from '@kit/toast';
import { chatRefText, dragGesture, listRefText, t, useMe } from '@shell';
import { readRaw } from '@lib/storage';
import { chatApi } from '../data/api';
import { collabSuggest, quickMeet, triggerFromToken, type CollabItem, type CollabKind, type CollabTrigger } from '../data/collab';
import { toWireBody } from '../data/format';
import type { SharedPath } from '../data/share';
import { me } from '../data/store';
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
import './icons';
import { moveActive, replaceWord, SuggestList, wordAt, type Suggestion, type SuggestOption } from './composer/suggest';
import { completePath, EmojiPicker, FileBrowserDialog, GifPicker, looksLikePath, suggestPaths, VoiceRecorder, type PathHit } from './pickers';

/** What was written, ready to go. */
export interface Draft {
  /** As typed. */
  readonly text: string;
  /** The wire body (toWireBody). */
  readonly body: string;
  readonly files: readonly File[];
  readonly paths: readonly SharedPath[];
  readonly reply: ReplyTarget | null;
  readonly voice: boolean;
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
  readonly edit: (id: string, body: string) => Promise<void>;
  readonly typing: () => void;
}

const PLUGIN_OF: Readonly<Record<CollabKind, string>> = { list: 'lists', poll: 'polls', meet: 'meet' };
const ICON_OF: Readonly<Record<CollabKind, IconName>> = { list: 'list-checks', poll: 'vote', meet: 'video' };
const MAX_HEIGHT = 200;

function enterSends(): boolean {
  return readRaw('aird-chat-enter-to-send', 'local') !== '0';
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t('chat.composer.failed');
}

function takeDraft(state: ComposerState, voice: File | null): Draft | null {
  const text = voice ? '' : state.text.value;
  const files = voice ? [voice] : state.files.value;
  const paths = voice ? [] : state.paths.value;
  if (!text.trim() && !files.length && !paths.length) return null;
  const draft: Draft = { text, body: text.trim() ? toWireBody(text) : '', files, paths, reply: state.reply.value, voice: voice !== null };
  if (!voice) {
    state.text.value = '';
    state.files.value = [];
    state.paths.value = [];
  }
  state.reply.value = null;
  return draft;
}

function restoreDraft(state: ComposerState, draft: Draft): void {
  if (draft.text) state.text.value = state.text.value ? `${draft.text}\n${state.text.value}` : draft.text;
  if (!draft.voice) {
    state.files.value = [...draft.files, ...state.files.value];
    state.paths.value = [...draft.paths, ...state.paths.value];
  }
  state.reply.value ??= draft.reply;
}

function setCaret(area: { current: HTMLTextAreaElement | null }, start: number, end = start): void {
  requestAnimationFrame(() => {
    const el = area.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(start, end);
  });
}

/** Wrap the selection in a mark (or insert an empty pair to type into). */
function wrapSelection(area: { current: HTMLTextAreaElement | null }, state: ComposerState, before: string, after = before): void {
  const el = area.current;
  if (!el) return;
  const { selectionStart: start, selectionEnd: end, value } = el;
  state.text.value = value.slice(0, start) + before + value.slice(start, end) + after + value.slice(end);
  setCaret(area, start + before.length, end + before.length);
}

function insertAtCaret(area: { current: HTMLTextAreaElement | null }, state: ComposerState, text: string): void {
  const el = area.current;
  const value = state.text.value;
  const start = el ? el.selectionStart : value.length;
  const end = el ? el.selectionEnd : value.length;
  state.text.value = value.slice(0, start) + text + value.slice(end);
  setCaret(area, start + text.length);
}

async function addLink(area: { current: HTMLTextAreaElement | null }, state: ComposerState): Promise<void> {
  const el = area.current;
  const start = el?.selectionStart ?? state.text.value.length;
  const end = el?.selectionEnd ?? start;
  const url = await promptDialog({
    title: t('chat.composer.linkTitle'),
    label: t('chat.composer.linkUrl'),
    placeholder: 'https://',
    confirmLabel: t('chat.composer.linkAdd'),
    validate: (value) => (/^(?:https?:\/\/|mailto:)\S+$/i.test(value.trim()) ? null : t('chat.composer.linkInvalid')),
  });
  if (!url) return;
  const value = state.text.value;
  const label = value.slice(start, end) || url.trim();
  const link = `[${label}](${url.trim()})`;
  state.text.value = value.slice(0, start) + link + value.slice(end);
  setCaret(area, start + link.length);
}

interface SuggestApi {
  readonly suggestion: Signal<Suggestion | null>;
  readonly refresh: () => void;
  readonly onKey: (event: KeyboardEvent) => boolean;
  readonly pick: (index: number) => Promise<void>;
  readonly close: () => void;
}

function mentionOptions(c: Conversation, query: string): SuggestOption[] {
  const needle = query.toLowerCase();
  return c.members
    .filter((m) => m.username !== me.value)
    .filter((m) => m.username.toLowerCase().includes(needle) || (m.display_name ?? '').toLowerCase().includes(needle))
    .slice(0, 8)
    .map((m) => ({ id: m.username, label: m.display_name || m.username, hint: `@${m.username}`, lead: (m.display_name || m.username).charAt(0).toUpperCase() }));
}

function collabOptions(trig: CollabTrigger, items: readonly CollabItem[]): SuggestOption[] {
  const options: SuggestOption[] = items.map((item) => ({ id: `i:${item.id}`, label: item.title || item.token, hint: item.token, icon: ICON_OF[trig.kind] }));
  if (trig.kind === 'meet') options.push({ id: 'create', label: t('chat.composer.createMeeting'), icon: 'plus' });
  options.push({ id: 'keep', label: t('chat.composer.keepSigil', { sigil: trig.sigil }), icon: 'x' });
  return options;
}

function pathOptions(hits: readonly PathHit[]): SuggestOption[] {
  return hits.map((hit) => ({ id: hit.rel, label: hit.isDir ? `${hit.name}/` : hit.name, icon: hit.isDir ? 'folder' : 'file' }));
}

function folderPrefix(word: string): string {
  return word.slice(0, word.lastIndexOf('/') + 1);
}

function useSuggestions(target: ComposerTarget, state: ComposerState, area: { current: HTMLTextAreaElement | null }, plugins: Readonly<Record<string, boolean | undefined>>): SuggestApi {
  const suggestion = useSignal<Suggestion | null>(null);
  const items = useRef<readonly CollabItem[]>([]);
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
    const next = replaceWord(state.text.value, start, end, insert);
    state.text.value = next.text;
    setCaret(area, next.caret);
  };

  const showCollab = (w: { start: number; end: number; word: string }, trig: CollabTrigger): void => {
    suggestion.value = { kind: 'collab', ...w, options: collabOptions(trig, []), active: 0 };
    later(120, async (signal) => {
      const found = await collabSuggest(trig.kind, trig.query, signal);
      if (signal.aborted) return;
      items.current = found;
      suggestion.value = { kind: 'collab', ...w, options: collabOptions(trig, found), active: 0 };
    });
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
    const el = area.current;
    if (!el || el.selectionStart !== el.selectionEnd) {
      close();
      return;
    }
    const w = wordAt(el.value, el.selectionStart);
    if (!w.word || w.word === suppressed.current) {
      close();
      return;
    }
    tabStep.current = 0;
    if (w.word.startsWith('@') && target.group) {
      const options = mentionOptions(target.group, w.word.slice(1));
      suggestion.value = options.length ? { kind: 'mention', ...w, options, active: 0 } : null;
      return;
    }
    const trig = target.convId ? triggerFromToken(w.word) : null;
    if (trig && plugins[PLUGIN_OF[trig.kind]]) showCollab(w, trig);
    else if (target.convId && looksLikePath(w.word)) showPaths(w);
    else close();
  };

  const pickCollab = async (s: Suggestion, id: string): Promise<void> => {
    const convId = target.convId;
    if (!convId) return;
    if (id === 'keep') {
      suppressed.current = s.word;
      close();
      return;
    }
    close();
    let token = '';
    if (id === 'create') {
      const trig = triggerFromToken(s.word);
      const title = await promptDialog({ title: t('chat.composer.createMeeting'), label: t('chat.composer.meetingTitle'), value: trig?.query ?? '', confirmLabel: t('chat.composer.create') });
      if (title === null) return;
      token = await quickMeet(convId, title);
    } else {
      const item = items.current.find((row) => `i:${row.id}` === id);
      if (!item) return;
      const data = await chatApi.addRef(convId, { kind: item.kind, id: item.id });
      token = data.ref.token ?? item.token;
    }
    replace(s.start, s.end, token ? `${token} ` : '');
  };

  const pickPath = (s: Suggestion, index: number): void => {
    const hit = hits.current[index];
    if (!hit) return;
    stagePaths(target.key, [{ path: hit.rel, isDir: hit.isDir }]);
    replace(s.start, s.end, folderPrefix(s.word));
    close();
  };

  const pick = async (index: number): Promise<void> => {
    const s = suggestion.value;
    const option = s?.options[index];
    if (!s || !option) return;
    try {
      if (s.kind === 'mention') {
        replace(s.start, s.end, `@${option.id} `);
        close();
      } else if (s.kind === 'path') {
        pickPath(s, index);
      } else {
        await pickCollab(s, option.id);
      }
    } catch (error) {
      toast({ message: errorText(error), tone: 'error' });
    }
  };

  const tabComplete = async (s: Suggestion, step: number): Promise<void> => {
    tabStep.current += step;
    const result = await completePath(s.word, tabStep.current);
    if (result.hit && !result.hit.isDir) {
      stagePaths(target.key, [{ path: result.hit.rel, isDir: false }]);
      replace(s.start, s.end, folderPrefix(s.word));
      close();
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
      void pick(s.active);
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
        {t('chat.composer.replyingTo')} <q>{reply.quote}</q>
      </span>
      <IconButton icon="x" label={t('chat.composer.cancelReply')} size="xs" variant="ghost" onClick={() => (state.reply.value = null)} />
    </div>
  );
}

type Panel = 'emoji' | 'gif' | null;
type Area = { current: HTMLTextAreaElement | null };

/** Ctrl/Cmd+B, I and K: bold, italic, link. */
function formatShortcut(event: KeyboardEvent, area: Area, state: ComposerState): boolean {
  const key = event.key.toLowerCase();
  if (!(event.ctrlKey || event.metaKey) || !['b', 'i', 'k'].includes(key)) return false;
  event.preventDefault();
  if (key === 'k') void addLink(area, state);
  else wrapSelection(area, state, key === 'b' ? '**' : '*');
  return true;
}

/** Enter sends (Ctrl/Cmd+Enter when the old 'aird-chat-enter-to-send' switch is off). */
function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return false;
  const mod = event.ctrlKey || event.metaKey;
  return enterSends() ? !mod : mod;
}

type Tool = 'files' | 'browse' | 'gif' | 'voice' | 'meet';

function DesktopTools({ target, canMeet, gifOpen, area, state, onTool, onGif }: Readonly<{ target: ComposerTarget; canMeet: boolean; gifOpen: boolean; area: Area; state: ComposerState; onTool: (what: Tool) => void; onGif: () => void }>) {
  return (
    <div class="chat-composer-tools" role="toolbar" aria-label={t('chat.composer.tools')}>
      <IconButton icon="bold" label={t('chat.composer.bold')} shortcut="Mod+B" size="sm" variant="ghost" onClick={() => wrapSelection(area, state, '**')} />
      <IconButton icon="italic" label={t('chat.composer.italic')} shortcut="Mod+I" size="sm" variant="ghost" onClick={() => wrapSelection(area, state, '*')} />
      <IconButton icon="link" label={t('chat.composer.link')} shortcut="Mod+K" size="sm" variant="ghost" onClick={() => addLink(area, state)} />
      <IconButton icon="paperclip" label={t('chat.composer.upload')} size="sm" variant="ghost" onClick={() => onTool('files')} />
      {target.convId ? <IconButton icon="folder" label={t('chat.composer.browse')} size="sm" variant="ghost" onClick={() => onTool('browse')} /> : null}
      <IconButton icon="image" label={t('chat.composer.gif')} size="sm" variant="ghost" pressed={gifOpen} onClick={onGif} />
      {canMeet ? <IconButton icon="video" label={t('chat.composer.quickMeet')} size="sm" variant="ghost" onClick={() => onTool('meet')} /> : null}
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

function toolEntries(target: ComposerTarget, open: (what: Tool) => void, canMeet: boolean): MenuEntry[] {
  const entries: MenuEntry[] = [{ id: 'files', label: t('chat.composer.upload'), icon: 'paperclip', run: () => open('files') }];
  if (target.convId) entries.push({ id: 'browse', label: t('chat.composer.browse'), icon: 'folder', run: () => open('browse') });
  entries.push({ id: 'gif', label: t('chat.composer.gif'), icon: 'image', run: () => open('gif') }, { id: 'voice', label: t('chat.composer.voice'), icon: 'mic', run: () => open('voice') });
  if (canMeet) entries.push({ id: 'meet', label: t('chat.composer.quickMeet'), icon: 'video', run: () => open('meet') });
  return entries;
}

export function Composer({ target }: Readonly<{ target: ComposerTarget }>) {
  const state = composerFor(target.key);
  const area = useRef<HTMLTextAreaElement>(null);
  const [refOver, setRefOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const gifInput = useRef<HTMLInputElement>(null);
  const emojiAnchor = useRef<HTMLDivElement>(null);
  const panel = useSignal<Panel>(null);
  const browsing = useSignal(false);
  const recording = useSignal(false);
  const listId = useId();
  const phone = useBreakpoint() === 'phone';
  const who = useMe();
  const plugins = who?.plugins ?? {};
  const canMeet = target.convId !== null && plugins['meet'] === true;
  const suggest = useSuggestions(target, state, area, plugins);
  const text = state.text.value;
  const editing = state.editing.value;
  const hasContent = text.trim() !== '' || state.files.value.length > 0 || state.paths.value.length > 0;

  // Grow with the text, up to a limit.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

  // Focus when a reply or an edit starts.
  useEffect(() => {
    if (state.reply.value || editing) area.current?.focus();
  }, [state.reply.value, editing]);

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
      await target.edit(edit.id, toWireBody(value));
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
    const draft = takeDraft(state, voice);
    if (!draft) return;
    suggest.close();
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

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLTextAreaElement>): void => {
    if (suggest.onKey(event)) {
      event.preventDefault();
      return;
    }
    if (event.isComposing || formatShortcut(event, area, state)) return;
    if (event.key === 'Escape' && (editing || state.reply.value)) {
      event.preventDefault();
      if (editing) cancelEdit();
      else state.reply.value = null;
      return;
    }
    if (isSendKey(event)) {
      event.preventDefault();
      void submit();
    }
  };

  const onPaste = (event: TargetedClipboardEvent<HTMLTextAreaElement>): void => {
    const data = event.clipboardData;
    const kind = pasteKind(data);
    if (!kind) {
      requestAnimationFrame(suggest.refresh);
      return;
    }
    event.preventDefault();
    const plain = kind === 'inline' ? (data?.getData('text/plain') ?? '') : '';
    void pastedFiles(data).then((files) => {
      if (files?.length) stageFiles(target.key, files);
      if (plain.trim()) insertAtCaret(area, state, plain);
    });
  };

  const open = (what: Tool): void => {
    if (what === 'files') fileInput.current?.click();
    else if (what === 'browse') browsing.value = true;
    else if (what === 'gif') panel.value = 'gif';
    else if (what === 'voice') recording.value = true;
    else void startMeet();
  };

  const startMeet = async (): Promise<void> => {
    if (!target.convId) return;
    const title = await promptDialog({ title: t('chat.composer.quickMeet'), label: t('chat.composer.meetingTitle'), confirmLabel: t('chat.composer.create') });
    if (title === null) return;
    try {
      const token = await quickMeet(target.convId, title);
      if (token) insertAtCaret(area, state, `${token} `);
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

  const s = suggest.suggestion.value;
  const activeOption = s?.options.length ? `${listId}-${s.active}` : undefined;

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
        if (gesture.kind === 'list') insertAtCaret(area, state, listRefText(gesture.slug));
        else insertAtCaret(area, state, chatRefText(gesture.title, gesture.quote));
      }}
    >
      <ContextBar state={state} onCancelEdit={cancelEdit} />
      <Pending state={state} />
      <SuggestList id={listId} suggestion={suggest.suggestion} label={t('chat.composer.suggestions')} onPick={(index) => void suggest.pick(index)} />
      <div class="chat-composer-row" ref={emojiAnchor}>
        {phone ? (
          <MenuButton entries={toolEntries(target, open, canMeet)} label={t('chat.composer.attachMenu')} icon="plus" variant="ghost" size="sm" />
        ) : (
          <DesktopTools target={target} canMeet={canMeet} gifOpen={panel.value === 'gif'} area={area} state={state} onTool={open} onGif={() => (panel.value = panel.value === 'gif' ? null : 'gif')} />
        )}
        <textarea
          ref={area}
          class="chat-input"
          rows={1}
          value={text}
          placeholder={target.label}
          aria-label={target.label}
          aria-autocomplete="list"
          aria-controls={s ? listId : undefined}
          aria-activedescendant={activeOption}
          onInput={(event) => {
            state.text.value = event.currentTarget.value;
            if (event.currentTarget.value.trim()) target.typing();
            suggest.refresh();
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') suggest.refresh();
          }}
          onClick={suggest.refresh}
          onBlur={() => setTimeout(suggest.close, 150)}
          onPaste={onPaste}
        />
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
          area.current?.focus();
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
          area.current?.focus();
        }}
      />
      <Popover anchor={emojiAnchor.current} open={panel.value !== null} onClose={() => (panel.value = null)} placement="top-end" role="dialog" label={panel.value === 'gif' ? t('chat.composer.gif') : t('chat.composer.emoji')} focus>
        <PickerPanel panel={panel.value} onEmoji={(emoji) => insertAtCaret(area, state, emoji)} onGif={(item) => void pickGif(item)}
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
            area.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
