// Standard folders (Inbox, Drafts, Sent, …) come first in the order people
// expect, named in their language whatever the server calls them, and can't be
// deleted; other folders follow in their own order, nested.
import { describe, expect, it } from 'vitest';
import { t } from '@shell';
import { buildTree, descendants, flattenTree, mailboxIcon, mailboxName, mailboxPath, PROTECTED_ROLES, ROLE_ORDER } from './mailboxes';
import type { Mailbox } from './types';

const LIST: Mailbox[] = [
  { id: 'z', name: 'Zeta', parentId: null, sortOrder: 1 },
  { id: 'tr', name: 'Deleted Items', role: 'trash' },
  { id: 'se', name: 'Sent Items', role: 'sent' },
  { id: 'a', name: 'Alpha', parentId: null, sortOrder: 1 },
  { id: 'ju', name: 'Spam', role: 'junk' },
  { id: 'in', name: 'INBOX', role: 'inbox' },
  { id: 'ar', name: 'Archive', role: 'archive' },
  { id: 'dr', name: 'Drafts', role: 'drafts' },
  { id: 'sc', name: 'Scheduled', role: 'scheduled' },
  { id: 'sn', name: 'Snoozed', role: 'snoozed' },
  { id: 'a1', name: 'Clients', parentId: 'a', sortOrder: 0 },
];

describe('standard folders', () => {
  it('come first, in the order people expect, then the rest in their own order', () => {
    expect(buildTree(LIST).map((node) => node.mailbox.id)).toEqual(['in', 'sn', 'dr', 'sc', 'se', 'ar', 'ju', 'tr', 'a', 'z']);
    expect(flattenTree(buildTree(LIST)).map((node) => [node.mailbox.id, node.depth])).toContainEqual(['a1', 1]);
    expect(ROLE_ORDER.slice(0, 3)).toEqual(['inbox', 'snoozed', 'drafts']);
  });

  it('are named in the person’s language whatever the server calls them', () => {
    expect(mailboxName({ id: 'in', name: 'INBOX', role: 'inbox' })).toBe(t('mail.role.inbox'));
    expect(mailboxName({ id: 'tr', name: 'Deleted Items', role: 'trash' })).toBe(t('mail.role.trash'));
    expect(mailboxName({ id: 'a', name: 'Alpha' })).toBe('Alpha');
    expect(mailboxIcon({ id: 'in', role: 'inbox' })).toBe('inbox');
    expect(mailboxIcon({ id: 'a', name: 'Alpha' })).toBe('folder');
  });

  it('can’t be deleted or renamed', () => {
    for (const role of ['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'scheduled', 'snoozed']) expect(PROTECTED_ROLES.has(role)).toBe(true);
    expect(PROTECTED_ROLES.has('important')).toBe(false);
  });

  it('nest other folders, shown by path', () => {
    const byId = new Map(LIST.map((box) => [box.id, box]));
    const clients = byId.get('a1');
    expect(clients ? mailboxPath(clients, byId) : '').toBe('Alpha / Clients');
    expect(descendants('a', LIST)).toEqual(['a', 'a1']);
  });
});
