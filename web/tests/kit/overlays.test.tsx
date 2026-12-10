import { act, fireEvent, render, screen } from '@testing-library/preact';
import { render as renderNow } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmDialog, Dialog, DialogHost, openDialog, promptDialog } from '@kit/dialog';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Toaster, toast, toasts } from '@kit/toast';

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('MenuButton', () => {
  const archive = vi.fn();
  const remove = vi.fn();
  const moveTo = vi.fn();
  const entries: MenuEntry[] = [
    { id: 'archive', label: 'Archive', icon: 'archive', shortcut: 'E', run: archive },
    { id: 'move', label: 'Move to', items: [{ id: 'work', label: 'Work', run: moveTo }] },
    { kind: 'separator' },
    { id: 'delete', label: 'Delete', danger: true, disabled: true, run: remove },
  ];

  afterEach(() => vi.clearAllMocks());

  function open() {
    render(<MenuButton entries={entries} label="More actions" />);
    const trigger = screen.getByRole('button', { name: 'More actions' });
    fireEvent.click(trigger);
    return trigger;
  }

  it('opens with focus on the first item and runs an item with Enter', () => {
    const trigger = open();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const first = screen.getByRole('menuitem', { name: /Archive/ });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Enter' });
    expect(archive).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('moves with arrows and type-ahead, and never runs a disabled item', () => {
    open();
    const first = screen.getByRole('menuitem', { name: /Archive/ });
    fireEvent.keyDown(first, { key: 'ArrowUp' });
    const last = screen.getByRole('menuitem', { name: /Delete/ });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: 'Enter' });
    expect(remove).not.toHaveBeenCalled();
    fireEvent.keyDown(last, { key: 'm' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /Move to/ }));
  });

  it('opens a submenu with ArrowRight and closes everything after a choice', () => {
    open();
    const move = screen.getByRole('menuitem', { name: /Move to/ });
    move.focus();
    fireEvent.keyDown(move, { key: 'ArrowRight' });
    const work = screen.getByRole('menuitem', { name: 'Work' });
    expect(document.activeElement).toBe(work);
    fireEvent.click(work);
    expect(moveTo).toHaveBeenCalledOnce();
    expect(screen.queryAllByRole('menu')).toHaveLength(0);
  });

  it('opens on ArrowUp with focus on the last item', () => {
    render(<MenuButton entries={entries} label="More actions" />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /Delete/ }));
  });

  it('closes on Escape and gives focus back to the button', () => {
    const trigger = open();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: /Archive/ }), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('confirm and prompt dialogs', () => {
  it('resolves true when confirmed', async () => {
    render(<DialogHost />);
    let answer: boolean | undefined;
    act(() => {
      void confirmDialog({ title: 'Delete 3 files?', confirmLabel: 'Delete', danger: true }).then((value) => (answer = value));
    });
    expect(screen.getByRole('heading', { name: 'Delete 3 files?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await flush();
    expect(answer).toBe(true);
  });

  it('resolves false on cancel', async () => {
    render(<DialogHost />);
    let answer: boolean | undefined;
    act(() => {
      void confirmDialog({ title: 'Leave?' }).then((value) => (answer = value));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(answer).toBe(false);
  });

  it('validates prompt text before resolving', async () => {
    render(<DialogHost />);
    let answer: string | null | undefined;
    act(() => {
      void promptDialog({
        title: 'New folder',
        label: 'Name',
        validate: (text) => (text.trim() ? null : 'Type a name'),
      }).then((value) => (answer = value));
    });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await flush();
    expect(answer).toBeUndefined();
    expect(screen.getByText('Type a name')).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Reports' } });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await flush();
    expect(answer).toBe('Reports');
  });
});

describe('layers inside a modal dialog', () => {
  // The page behind a modal is inert, so popovers and toasts must render inside it.
  afterEach(() => {
    toasts.value = [];
  });

  it('puts a menu opened in the dialog, and a toast shown meanwhile, inside the dialog', async () => {
    const { rerender } = render(
      <>
        <Dialog open onClose={() => {}} title="Rename folder">
          <MenuButton entries={[{ id: 'red', label: 'Red', run: () => {} }]} label="Colour" />
        </Dialog>
        <Toaster />
      </>,
    );
    await flush();
    const dialog = document.querySelector('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Colour' }));
    expect(dialog?.contains(screen.getByRole('menu'))).toBe(true);

    act(() => {
      toast('Saved');
    });
    await flush();
    expect(dialog?.contains(screen.getByText('Saved'))).toBe(true);

    rerender(
      <>
        <Dialog open={false} onClose={() => {}} title="Rename folder">
          <span />
        </Dialog>
        <Toaster />
      </>,
    );
    await flush();
    await flush();
    expect(dialog?.contains(screen.getByText('Saved'))).toBe(false);
  });

  it('lets go of a dialog that opens and goes before effects run', async () => {
    // Rendered without act(), so the dialog unmounts before Preact's passive effects
    // run. Later toasts must still show on the page, not in its detached box.
    const box = document.createElement('div');
    document.body.append(box);
    renderNow(
      <Dialog open onClose={() => {}} title="Quick">
        <span />
      </Dialog>,
      box,
    );
    renderNow(null, box);
    box.remove();
    render(<Toaster />);
    act(() => {
      toast('After the quick dialog');
    });
    await flush();
    expect(screen.getByText('After the quick dialog').isConnected).toBe(true);
  });
});

describe('toast buttons', () => {
  afterEach(() => {
    toasts.value = [];
  });

  it('shows up to two buttons and runs the one pressed', async () => {
    const join = vi.fn();
    const snooze = vi.fn();
    const extra = vi.fn();
    render(<Toaster />);
    act(() => {
      toast({
        message: 'Stand-up in 5 minutes',
        timeoutMs: 0,
        action: { label: 'Join', run: join },
        actions: [
          { label: 'Snooze', run: snooze },
          { label: 'Third', run: extra },
        ],
      });
    });
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Third' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }));
    await vi.waitFor(() => expect(snooze).toHaveBeenCalledTimes(1));
    expect(join).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(toasts.value).toHaveLength(0));
  });
});

describe('dialogs of your own', () => {
  it('waits for the answer, keeps several open, and lets each go once it has closed', async () => {
    render(<DialogHost />);
    const answers: (string | null)[] = [];
    const ask = (title: string) =>
      act(() => {
        void openDialog<string>((slot) => (
          <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={title}>
            <button type="button" onClick={() => slot.done(`${title}: yes`)}>
              {`Answer ${title}`}
            </button>
          </Dialog>
        )).then((value) => answers.push(value));
      });
    ask('First');
    ask('Second');
    expect(screen.getByRole('heading', { name: 'First' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Second' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Answer Second' }));
    await flush();
    expect(answers).toEqual(['Second: yes']);

    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    await flush();
    expect(answers).toEqual(['Second: yes', null]);
  });

  it('lets a dialog go even if it never says it has closed', async () => {
    vi.useFakeTimers();
    try {
      render(<DialogHost />);
      let answer: string | null | undefined;
      act(() => {
        void openDialog<string>((slot) => (
          <Dialog open={slot.open} onClose={() => slot.done(null)} title="Forgetful">
            <button type="button" onClick={() => slot.done('done')}>
              Done
            </button>
          </Dialog>
        )).then((value) => (answer = value));
      });
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      await flush();
      expect(answer).toBe('done');
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.queryByRole('heading', { name: 'Forgetful' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Escape in a dialog', () => {
  /**
   * Escape as a browser handles it with a modal dialog open: keydown at whatever
   * has focus; unless that is prevented ('kept'), `cancel` at the dialog; unless
   * that is refused ('refused'), the dialog closes and focus falls out ('closed').
   * Chromium lets a page refuse a close request only after a click or key press
   * (Escape doesn't count), so a second Escape in a row can't be refused.
   */
  function pressEscape(dialog: HTMLDialogElement, { refusable = true } = {}): 'kept' | 'refused' | 'closed' {
    if (!fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })) return 'kept';
    if (!dialog.dispatchEvent(new Event('cancel', { cancelable: refusable }))) return 'refused';
    (document.activeElement as HTMLElement | null)?.blur();
    dialog.close(); // happy-dom fires `close` at once; browsers queue it
    return 'closed';
  }

  it('asks onClose, and a dialog its parent keeps stays open with focus inside', async () => {
    const onClose = vi.fn(); // the parent keeps it: unsaved input
    render(
      <Dialog open onClose={onClose} title="Rename file" dismissable={false} initialFocus="input">
        <label>
          Name <input />
        </label>
      </Dialog>,
    );
    await flush();
    const dialog = document.querySelector('dialog')!;
    const name = screen.getByLabelText('Name');
    expect(document.activeElement).toBe(name);

    // The dialog handles the key, so the browser has no close request to force.
    expect(pressEscape(dialog)).toBe('kept');
    expect(pressEscape(dialog)).toBe('kept');
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(name);

    // Focus had left (a press on the dialog's text), so the key went to <body>.
    act(() => name.blur());
    expect(pressEscape(dialog)).toBe('refused');
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(name);

    // A close request the page couldn't refuse: the dialog comes straight back.
    act(() => name.blur());
    expect(pressEscape(dialog, { refusable: false })).toBe('closed');
    expect(onClose).toHaveBeenCalledTimes(4);
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(name);
  });

  it('closes when the parent lets it, dismissable or not', async () => {
    function Host({ dismissable }: Readonly<{ dismissable: boolean }>) {
      const [open, setOpen] = useState(true);
      return (
        <Dialog open={open} onClose={() => setOpen(false)} title="Event" dismissable={dismissable}>
          <button type="button">Save</button>
        </Dialog>
      );
    }
    for (const dismissable of [true, false]) {
      const { unmount } = render(<Host dismissable={dismissable} />);
      await flush();
      const dialog = document.querySelector('dialog')!;
      act(() => screen.getByRole('button', { name: 'Save' }).focus());
      expect(pressEscape(dialog)).toBe('kept');
      await flush();
      expect(dialog.open).toBe(false);
      unmount();
    }
  });

  it('closes only the dialog opened inside another', async () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(
      <Dialog open onClose={outer} title="Edit event" dismissable={false}>
        <Dialog open onClose={inner} title="Pick a colour">
          <button type="button">Red</button>
        </Dialog>
      </Dialog>,
    );
    await flush();
    const red = screen.getByRole('button', { name: 'Red' });
    act(() => red.focus());
    expect(pressEscape(red.closest('dialog')!)).toBe('kept');
    expect(inner).toHaveBeenCalledOnce();
    expect(outer).not.toHaveBeenCalled();
  });
});
