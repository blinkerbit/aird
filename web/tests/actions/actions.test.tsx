// Actions: shortcuts, the registry, and running with confirm, Undo and errors.
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  actionContext,
  actionsFor,
  createShortcuts,
  ensureAction,
  parseShortcut,
  registerActions,
  runAction,
  runActionById,
  runningActions,
  setLocation,
  setSectionLookup,
  setSelection,
  shortcutLabels,
  strokeMatches,
  useAction,
} from '@actions';
import type { ActionDef } from '@contracts/actions';
import type { SectionManifest } from '@contracts/section';
import type { EntityRef } from '@contracts/wire.generated';
import { DialogHost } from '@kit/dialog';
import { toasts } from '@kit/toast';

const key = (init: KeyboardEventInit & { key: string }) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });

function action(id: `${string}.${string}`, extra: Partial<ActionDef> = {}): ActionDef {
  return { id, label: 'core.action.ok', when: () => true, run: vi.fn(() => Promise.resolve()), ...extra };
}

const cleanups: (() => void)[] = [];
const register = (defs: ActionDef[]) => cleanups.push(registerActions(defs));

afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
  toasts.value = [];
  actionContext.value = { selection: [], section: '', route: '' };
});

describe('shortcuts', () => {
  it('reads keys, chords, symbols and sequences', () => {
    expect(parseShortcut(['g i', 'mod+k'])).toEqual([
      [expect.objectContaining({ key: 'g' }), expect.objectContaining({ key: 'i' })],
      [expect.objectContaining({ key: 'k', mod: true })],
    ]);
    const [[hash]] = parseShortcut('#') as [[ReturnType<typeof parseShortcut>[0][0]]];
    expect(strokeMatches(hash, key({ key: '#', shiftKey: true, code: 'Digit3' }), false)).toBe(true);
    const [[shift3]] = parseShortcut('shift+3') as [[ReturnType<typeof parseShortcut>[0][0]]];
    expect(strokeMatches(shift3, key({ key: '£', shiftKey: true, code: 'Digit3' }), false)).toBe(true);
    const [[e]] = parseShortcut('e') as [[ReturnType<typeof parseShortcut>[0][0]]];
    expect(strokeMatches(e, key({ key: 'E', shiftKey: true }), false)).toBe(false);
    const [[modK]] = parseShortcut('mod+k') as [[ReturnType<typeof parseShortcut>[0][0]]];
    expect(strokeMatches(modK, key({ key: 'k', metaKey: true }), true)).toBe(true);
    expect(strokeMatches(modK, key({ key: 'k', ctrlKey: true }), false)).toBe(true);
    expect(strokeMatches(modK, key({ key: 'k', ctrlKey: true }), true)).toBe(false);
  });

  it('labels shortcuts the way the keyboard says them', () => {
    expect(shortcutLabels('mod+k', true)).toEqual(['⌘K']);
    expect(shortcutLabels('mod+shift+enter', false)).toEqual(['Ctrl+Shift+↵']);
    expect(shortcutLabels('g i')).toEqual(['G', 'I']);
  });

  it('runs single keys, waits for the second key of a sequence, and ignores typing', () => {
    let at = 0;
    const archive = vi.fn();
    const inbox = vi.fn();
    const send = vi.fn();
    const shortcuts = createShortcuts({
      now: () => at,
      bindings: () => [
        { shortcut: 'e', run: archive },
        { shortcut: 'g i', run: inbox },
        { shortcut: 'mod+enter', run: send },
      ],
    });
    expect(shortcuts.handle(key({ key: 'e' }))).toBe(true);
    expect(archive).toHaveBeenCalledOnce();

    expect(shortcuts.handle(key({ key: 'g' }))).toBe(true);
    expect(shortcuts.waiting).toBe(true);
    expect(shortcuts.handle(key({ key: 'i' }))).toBe(true);
    expect(inbox).toHaveBeenCalledOnce();

    // Too slow: the second key starts over.
    shortcuts.handle(key({ key: 'g' }));
    at += 5000;
    expect(shortcuts.handle(key({ key: 'i' }))).toBe(false);
    expect(inbox).toHaveBeenCalledOnce();

    const input = document.createElement('input');
    document.body.append(input);
    const typed = key({ key: 'e' });
    input.dispatchEvent(typed);
    expect(shortcuts.handle(typed)).toBe(false);
    const chord = key({ key: 'Enter', ctrlKey: true });
    input.dispatchEvent(chord);
    expect(shortcuts.handle(chord)).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    input.remove();
  });

  it('skips bindings that do not apply now', () => {
    const first = vi.fn();
    const second = vi.fn();
    const shortcuts = createShortcuts({ bindings: () => [{ shortcut: 'x', when: () => false, run: first }, { shortcut: 'x', run: second }] });
    shortcuts.handle(key({ key: 'x' }));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });
});

describe('registry', () => {
  it('lists the actions that apply to the selection and section', () => {
    register([
      action('mail.archive', { when: (ctx) => ctx.selection.length > 0, bulk: true }),
      action('mail.compose'),
      action('chat.mute', { when: () => true }),
      action('core.help'),
      action('mail.broken', {
        when: () => {
          throw new Error('bad');
        },
      }),
    ]);
    setLocation('mail', '/mail');
    const ids = (filter = {}) => actionsFor(actionContext.value, filter).map((def) => def.id);
    expect(ids({ section: 'mail' })).toEqual(['mail.compose', 'core.help']);
    setSelection([{ kind: 'mail.thread', id: 't1' }]);
    expect(ids({ section: 'mail' })).toEqual(['mail.archive', 'mail.compose', 'core.help']);
    expect(ids({ bulk: true })).toEqual(['mail.archive']);
    // Moving to another section drops the selection.
    setLocation('chat', '/chat');
    expect(actionContext.value.selection).toEqual([]);
  });

  it('re-renders components when actions arrive', async () => {
    function Archive() {
      const archive = useAction('mail.archive');
      return archive ? <button type="button">{archive.label}</button> : <p>none</p>;
    }
    render(<Archive />);
    expect(screen.getByText('none')).toBeTruthy();
    register([action('mail.archive')]);
    expect(await screen.findByRole('button', { name: 'OK' })).toBeTruthy();
  });
});

describe('running', () => {
  it('shows a toast with Undo and marks the action running meanwhile', async () => {
    const undo = vi.fn(() => Promise.resolve());
    let finish: () => void = () => undefined;
    const def = action('mail.archive', { run: () => new Promise((resolve) => (finish = () => resolve({ message: 'Archived 2', undo }))) });
    const running = runAction(def);
    expect(runningActions.value.has('mail.archive')).toBe(true);
    // A second press while it runs does nothing.
    await expect(runAction(def)).resolves.toBe(false);
    finish();
    await expect(running).resolves.toBe(true);
    expect(runningActions.value.has('mail.archive')).toBe(false);
    expect(toasts.value).toEqual([expect.objectContaining({ message: 'Archived 2', tone: 'success', undo })]);
  });

  it('asks first when the action says so', async () => {
    render(<DialogHost />);
    const run = vi.fn(() => Promise.resolve());
    const def = action('files.delete', { label: 'core.action.clear', confirm: 'core.action.cancel', danger: true, run });
    const declined = runAction(def);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await expect(declined).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
    const accepted = runAction(def);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(dialog.querySelector('.btn-error, [data-variant="danger"]') ?? screen.getAllByRole('button', { name: 'Clear' }).at(-1)!);
    await expect(accepted).resolves.toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('says what went wrong', async () => {
    const def = action('mail.archive', { label: 'core.action.retry', run: () => Promise.reject(new Error('No connection.')) });
    await expect(runAction(def)).resolves.toBe(false);
    expect(toasts.value).toEqual([expect.objectContaining({ tone: 'error', message: "Couldn't Try again: No connection." })]);
  });
});

describe("another section's actions", () => {
  // Sections' actions stay registered once loaded, so each test uses its own section ids.
  const manifest = (id: string, actions?: SectionManifest['actions']): SectionManifest => ({
    id,
    title: 'core.action.ok',
    icon: 'share',
    plugin: id,
    routes: [],
    ...(actions ? { actions } : {}),
  });

  it("loads the section the id names, once, and runs its action on the caller's selection", async () => {
    const share = action('share.create', { bulk: true, when: (ctx) => ctx.selection.length > 0 && ctx.selection.every((ref) => ref.kind === 'files.path') });
    const load = vi.fn(() => Promise.resolve([share]));
    cleanups.push(setSectionLookup((id) => Promise.resolve(id === 'share' ? manifest('share', load) : undefined)));
    await expect(ensureAction('share.create')).resolves.toBe(share);
    await expect(ensureAction('share.create')).resolves.toBe(share);
    expect(load).toHaveBeenCalledOnce();
    const refs: EntityRef[] = [{ kind: 'files.path', id: 'Work/Q1/report.pdf', title: 'report.pdf', url: '/files/Work/Q1/report.pdf' }];
    setLocation('files', '/files/Work/Q1');
    await expect(runActionById('share.create', { ...actionContext.value, selection: refs })).resolves.toBe(true);
    expect(share.run).toHaveBeenCalledWith({ section: 'files', route: '/files/Work/Q1', selection: refs });
    // Not on an empty selection: its `when` says no.
    await expect(runActionById('share.create')).resolves.toBe(false);
  });

  it("is undefined when the person may not use the section, or the section has no such action", async () => {
    const notes = vi.fn(() => Promise.resolve([action('notes.add')]));
    cleanups.push(setSectionLookup((id) => (id === 'notes' ? manifest('notes', notes) : undefined)));
    await expect(ensureAction('secret.open')).resolves.toBeUndefined();
    await expect(ensureAction('notes.missing')).resolves.toBeUndefined();
    await expect(ensureAction('nodot')).resolves.toBeUndefined();
    await expect(runActionById('secret.open')).resolves.toBe(false);
    expect(notes).toHaveBeenCalledOnce();
  });

  it("tries again after the section's actions failed to load", async () => {
    const vote = action('polls.vote');
    const load = vi.fn<() => Promise<readonly ActionDef[]>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([vote]);
    cleanups.push(setSectionLookup((id) => (id === 'polls' ? manifest('polls', load) : undefined)));
    await expect(ensureAction('polls.vote')).resolves.toBeUndefined();
    await expect(ensureAction('polls.vote')).resolves.toBe(vote);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('knows only registered actions until the shell says where sections are', async () => {
    register([action('core.help')]);
    await expect(ensureAction('core.help')).resolves.toMatchObject({ id: 'core.help' });
    await expect(ensureAction('lists.add')).resolves.toBeUndefined();
  });
});
