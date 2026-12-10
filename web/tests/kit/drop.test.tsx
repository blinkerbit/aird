// Files coming in: drops (folders read all the way down) and the file chooser.
import { act, render } from '@testing-library/preact';
import { useRef } from 'preact/hooks';
import { describe, expect, it, vi } from 'vitest';
import { chooseFiles, type IncomingFile, readDrop, useFileDrop } from '@kit/drop';

const file = (name: string) => new File([name], name, { type: 'text/plain' });

interface FakeEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  file?: (ok: (file: File) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: FakeEntry[]) => void) => void };
}

function fileEntry(name: string): FakeEntry {
  return { name, isFile: true, isDirectory: false, file: (ok) => ok(file(name)) };
}

/** A folder whose reader hands out its children two at a time, as browsers do in batches. */
function folderEntry(name: string, children: FakeEntry[]): FakeEntry {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let at = 0;
      return {
        readEntries: (ok) => {
          ok(children.slice(at, at + 2));
          at += 2;
        },
      };
    },
  };
}

function transfer(entries: FakeEntry[]): DataTransfer {
  const items = entries.map((entry) => ({
    kind: 'file',
    webkitGetAsEntry: () => entry,
    getAsFile: () => (entry.isFile ? file(entry.name) : null),
  }));
  return { items, files: [], types: ['Files'] } as unknown as DataTransfer;
}

const paths = (files: readonly IncomingFile[]) => files.map((one) => one.path);

describe('readDrop', () => {
  const dropped = () =>
    transfer([
      fileEntry('loose.txt'),
      folderEntry('Holiday', [fileEntry('a.jpg'), fileEntry('.DS_Store'), folderEntry('day 2', [fileEntry('b.jpg')]), fileEntry('c.jpg')]),
    ]);

  it('reads dropped folders all the way down, each file keeping its path, and leaves out system junk', async () => {
    expect(paths(await readDrop(dropped(), { folders: true }))).toEqual(['loose.txt', 'Holiday/a.jpg', 'Holiday/day 2/b.jpg', 'Holiday/c.jpg']);
  });

  it('skips folders unless asked, and takes plain file lists', async () => {
    expect(paths(await readDrop(dropped()))).toEqual(['loose.txt']);
    const plain = { items: [], files: [file('x.pdf')], types: ['Files'] } as unknown as DataTransfer;
    expect(paths(await readDrop(plain))).toEqual(['x.pdf']);
    expect(await readDrop(null)).toEqual([]);
  });
});

function Zone({ onFiles, enabled = true }: Readonly<{ onFiles: (files: IncomingFile[]) => void; enabled?: boolean }>) {
  const ref = useRef<HTMLDivElement>(null);
  const over = useFileDrop(ref, onFiles, { folders: true, enabled });
  return <div ref={ref} data-testid="zone" data-over={over.value ? '' : undefined} />;
}

function drag(target: Element, type: string, data: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: data });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('useFileDrop', () => {
  it('shows files are over it until they leave or drop, and hands over what was dropped', async () => {
    const onFiles = vi.fn();
    const { getByTestId } = render(<Zone onFiles={onFiles} />);
    const zone = getByTestId('zone');
    const data = transfer([fileEntry('a.txt'), folderEntry('Docs', [fileEntry('b.txt')])]);
    expect(drag(zone, 'dragenter', data).defaultPrevented).toBe(true);
    expect(zone.hasAttribute('data-over')).toBe(true);
    drag(zone, 'dragleave', data);
    expect(zone.hasAttribute('data-over')).toBe(false);
    drag(zone, 'dragenter', data);
    drag(zone, 'drop', data);
    expect(zone.hasAttribute('data-over')).toBe(false);
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    expect(paths(onFiles.mock.calls[0]![0] as IncomingFile[])).toEqual(['a.txt', 'Docs/b.txt']);
  });

  it('ignores drags of text, and every drag while switched off', () => {
    const onFiles = vi.fn();
    const { getByTestId, rerender } = render(<Zone onFiles={onFiles} />);
    const text = { items: [], files: [], types: ['text/plain'] } as unknown as DataTransfer;
    expect(drag(getByTestId('zone'), 'dragenter', text).defaultPrevented).toBe(false);
    rerender(<Zone onFiles={onFiles} enabled={false} />);
    expect(drag(getByTestId('zone'), 'dragenter', transfer([fileEntry('a.txt')])).defaultPrevented).toBe(false);
    expect(getByTestId('zone').hasAttribute('data-over')).toBe(false);
  });
});

describe('chooseFiles', () => {
  it('opens the chooser and answers what was chosen, with folder paths', async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      const chosen = [file('a.txt'), file('.DS_Store')];
      Object.defineProperty(chosen[0], 'webkitRelativePath', { value: 'Docs/a.txt' });
      Object.defineProperty(this, 'files', { value: chosen });
      this.dispatchEvent(new Event('change'));
    });
    try {
      const chosen = await chooseFiles({ folder: true });
      expect(paths(chosen)).toEqual(['Docs/a.txt']);
      expect(document.querySelector('input[type=file]')).toBeNull();
    } finally {
      click.mockRestore();
    }
  });

  it('answers nothing when cancelled', async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      this.dispatchEvent(new Event('cancel'));
    });
    try {
      expect(await chooseFiles({ multiple: false, accept: 'image/*' })).toEqual([]);
    } finally {
      click.mockRestore();
    }
  });
});
