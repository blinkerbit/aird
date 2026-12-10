// Deleting a tag takes it off every message in every mailbox; Undo puts the
// tag back where it was in the list and back on the same messages.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSetting, setSetting } from '@shell';
import type { MailTagDef } from '../settings/defs';
import { deleteTag } from './menus';

const fake = vi.hoisted(() => ({
  changes: [] as Record<string, unknown>[],
  found: new Map<string, string[]>(),
  toasts: [] as { message: string; undo?: () => unknown }[],
}));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      return { done: Promise.resolve({}), undo: () => Promise.resolve() };
    },
    jmap: (calls: readonly (readonly [string, Record<string, unknown>])[]) => Promise.resolve([{ ids: fake.found.get(String(calls[0]?.[1].accountId)) ?? [] }]),
  }),
}));
vi.mock('@kit/dialog', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), confirmDialog: () => Promise.resolve(true) }));
vi.mock('@kit/toast', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: (options: { message: string; undo?: () => unknown }) => {
    fake.toasts.push(options);
    return fake.toasts.length;
  },
}));

const TAGS: MailTagDef[] = [
  { keyword: 'work', name: 'Work', color: 'blue' },
  { keyword: 'client', name: 'Client', color: 'red' },
  { keyword: 'home', name: 'Home', color: 'green' },
];

beforeEach(async () => {
  fake.changes.length = 0;
  fake.toasts.length = 0;
  fake.found.clear();
  await setSetting('mail.tags', TAGS);
});

describe('deleting a tag', () => {
  it('takes it off every mailbox’s mail, and Undo puts it back in its place and on the same mail', async () => {
    fake.found.set('me', ['m1', 'm2']).set('team', ['t1']);
    await deleteTag(TAGS[1] as MailTagDef, [{ id: 'me' }, { id: 'team' }]);
    expect(getSetting<MailTagDef[]>('mail.tags').map((tag) => tag.keyword)).toEqual(['work', 'home']);
    expect(fake.changes.map((change) => [change.account, change.update])).toEqual([
      ['me', { m1: { 'keywords/client': null }, m2: { 'keywords/client': null } }],
      ['team', { t1: { 'keywords/client': null } }],
    ]);
    const shown = fake.toasts.at(-1);
    expect(shown?.message).toMatch(/3/);
    await shown?.undo?.();
    expect(getSetting<MailTagDef[]>('mail.tags').map((tag) => tag.keyword)).toEqual(['work', 'client', 'home']);
    expect(fake.changes.slice(2).map((change) => [change.account, change.update])).toEqual([
      ['me', { m1: { 'keywords/client': true }, m2: { 'keywords/client': true } }],
      ['team', { t1: { 'keywords/client': true } }],
    ]);
  });
});
