// The hooks components use: a list that renders as its query loads, rows that
// update in place, and one record kept loaded.
import { render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine, useEngineStatus, useQuery, useRecord, useRow } from '@engine';
import type { QuerySpec, Where } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';

const EMAIL: Where = { source: 'jmap', account: 'a1', type: 'Email' };

function server() {
  const fake = new FakeJmap();
  fake.put('Mailbox', [
    { id: 'inbox', name: 'Inbox', role: 'inbox' },
    { id: 'work', name: 'Work', role: null },
  ]);
  fake.put('Email', [
    { id: 'e1', mailboxIds: { inbox: true }, keywords: {}, subject: 'Hello', receivedAt: '2026-12-01T10:00:00Z' },
    { id: 'e2', mailboxIds: { work: true }, keywords: {}, subject: 'Report', receivedAt: '2026-12-02T10:00:00Z' },
  ]);
  return fake;
}

const list = (mailbox: string): QuerySpec => ({
  ...EMAIL,
  filter: { inMailbox: mailbox },
  sort: [{ property: 'receivedAt', isAscending: false }],
  properties: ['subject', 'keywords', 'mailboxIds', 'receivedAt'],
});

function Row({ id }: { readonly id: string }) {
  const email = useRow<{ id: string; subject: string; keywords: Record<string, boolean> }>(EMAIL, id);
  if (!email) return <li>…</li>;
  return <li>{email.keywords.$seen ? `${email.subject} (read)` : email.subject}</li>;
}

function Mailbox() {
  const [box, setBox] = useState('inbox');
  const emails = useQuery(list(box));
  const status = useEngineStatus();
  return (
    <section>
      <button type="button" onClick={() => setBox('work')}>
        Work
      </button>
      <p>{emails.status === 'ready' ? `${emails.total ?? 0} messages` : 'Loading'}</p>
      <p>{status.leader ? 'leader' : 'follower'}</p>
      <ul>{emails.ids.map((id) => (id ? <Row key={id} id={id} /> : null))}</ul>
    </section>
  );
}

function Folder({ id }: { readonly id: string }) {
  const { record, status } = useRecord<{ id: string; name: string }>({ ...EMAIL, type: 'Mailbox' }, id, ['name']);
  return <h1>{status === 'ready' ? (record?.name ?? 'Gone') : 'Loading'}</h1>;
}

afterEach(() => stopEngine());

describe('engine hooks', () => {
  it('renders a query, follows changes, and switches lists', async () => {
    const { engine } = startTestEngine({ server: server() });
    render(<Mailbox />);
    expect(screen.getByText('Loading')).toBeTruthy();
    await screen.findByText('Hello');
    await screen.findByText('1 messages');
    await screen.findByText('leader');

    engine.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true } } });
    await screen.findByText('Hello (read)');

    screen.getByRole('button', { name: 'Work' }).click();
    await screen.findByText('Report');
    expect(screen.queryByText('Hello (read)')).toBeNull();
  });

  it('keeps one record loaded', async () => {
    const fake = server();
    startTestEngine({ server: fake });
    render(<Folder id="work" />);
    expect(await screen.findByText('Work')).toBeTruthy();
    render(<Folder id="nope" />);
    expect(await screen.findByText('Gone')).toBeTruthy();
  });

  it('closes what an unmounted component opened', async () => {
    const fake = server();
    const { engine } = startTestEngine({ server: fake });
    const view = render(<Mailbox />);
    await screen.findByText('Hello');
    view.unmount();
    // Later changes no longer reach the page's mirror of the closed list.
    fake.patch('Email', 'e1', { subject: 'Changed' });
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e1').value).toBeUndefined());
  });
});
