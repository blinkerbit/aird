// Settings → Import and export, opened from a folder's menu
// (/mail/settings/io?account=…&folder=…&do=import|export): the folder is
// chosen, and the part asked for has the focus.
import { render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import manifest from '../manifest';

const RIGHTS = { mayReadItems: true, mayAddItems: true, mayRemoveItems: true, maySetSeen: true, maySetKeywords: true, mayCreateChild: true, mayRename: true, mayDelete: true, maySubmit: true };
const folder = (id: string, name: string, role: string | null) => ({ id, name, role, parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, isSubscribed: true, myRights: RIGHTS });

function server(): FakeJmap {
  const fake = new FakeJmap();
  fake.put('Mailbox', [folder('inbox', 'Inbox', 'inbox'), folder('trash', 'Trash', 'trash'), folder('work', 'Work', null)]);
  return fake;
}

async function ioPage(query: Readonly<Record<string, string>>) {
  const route = manifest.routes.find((entry) => entry.path === '/mail/settings/:page?');
  if (!route) throw new Error('no settings route');
  const Screen = (await route.load()).default;
  render(<Screen params={{ page: 'io' }} query={query} />);
}

const select = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name });

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
});

afterEach(() => {
  stopEngine();
  vi.restoreAllMocks();
});

describe('Import and export from a folder menu', () => {
  it('chooses the folder to export and puts the focus on Export', { timeout: 20_000 }, async () => {
    const fake = server();
    startTestEngine({ server: fake });
    await ioPage({ account: fake.accountId, folder: 'work', do: 'export' });
    await screen.findByRole('combobox', { name: 'What to export' }, { timeout: 10_000 });
    await waitFor(() => expect(select('What to export').value).toBe('work'), { timeout: 10_000 });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Export' })));
  });

  it('chooses the folder to import into and puts the focus on Choose files', { timeout: 20_000 }, async () => {
    const fake = server();
    startTestEngine({ server: fake });
    await ioPage({ account: fake.accountId, folder: 'work', do: 'import' });
    await waitFor(() => expect(select('Import into').value).toBe('work'), { timeout: 10_000 });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose files' })));
  });

  it('starts from the Inbox and all mail when nothing is asked for', { timeout: 20_000 }, async () => {
    startTestEngine({ server: server() });
    await ioPage({});
    await waitFor(() => expect(select('Import into').value).toBe('inbox'), { timeout: 10_000 });
    expect(select('What to export').value).toBe('');
  });
});
