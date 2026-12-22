// "Add to list" from Mail: Lists' action shows in the reader's message menu
// and the list's row menu once Lists' actions are loaded (only for people who
// may use Lists), for one email, with the email's account and subject.
import { cleanup, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actionContext, getAction, registerActions, setSectionLookup } from '@actions';
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { SectionManifest } from '@contracts/section';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import type { MenuEntry } from '@kit/menu';
import { t } from '@shell';
import { loadRecords } from '../data/load';
import { StalwartJmap } from '../data/stalwart.testing';
import { whereOf, type Email } from '../data/types';
import { readRoute } from '../state/route';
import { contextEntries, ROW_MENU } from '../list/ListPane';
import { cardMenu, type MenuState } from '../reader/Reader';
import { rowKey } from './context';
import { ELSEWHERE, elsewhereEntries, emailRef, selectionRefs, subjectsKey, titledRefs, useElsewhere } from './elsewhere';

// Lists' own definition is Lists' (sections don't import each other): the same shape, run recorded.
const ran = vi.hoisted(() => [] as ActionContext[]);
const addTo: ActionDef = {
  id: 'lists.addTo',
  label: 'lists.addTo.label',
  icon: 'list-checks',
  group: 'lists',
  when: (ctx) => ctx.selection.length === 1 && ['mail.email', 'chat.message'].includes(ctx.selection[0]?.kind ?? '') && ctx.selection[0]?.id !== '',
  run: (ctx) => {
    ran.push(ctx);
    return Promise.resolve();
  },
};

const ids = (entries: readonly MenuEntry[]) => entries.map((entry) => ('id' in entry ? entry.id : '|'));
const entry = (entries: readonly MenuEntry[], id: string) => entries.find((one) => 'id' in one && one.id === id) as (MenuEntry & { label: string; run: () => void }) | undefined;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let unregister: (() => void) | null = null;
let fake: StalwartJmap;

beforeEach(() => {
  ran.length = 0;
  fake = new StalwartJmap();
  startTestEngine({ server: fake });
  actionContext.value = { section: 'mail', route: '/mail', selection: [] };
});

afterEach(() => {
  cleanup();
  unregister?.();
  unregister = null;
  stopEngine();
});

describe('what actions get for an email', () => {
  it('carries the account and the subject as the title (no title until the subject is known)', () => {
    expect(emailRef('a1', 'M1', 'Lunch on Friday ')).toEqual({ kind: 'mail.email', id: 'M1', accountId: 'a1', title: 'Lunch on Friday' });
    expect(emailRef('a1', 'M1', '')).toEqual({ kind: 'mail.email', id: 'M1', accountId: 'a1', title: t('mail.list.noSubject') });
    expect(emailRef('a1', 'M1', null)).toMatchObject({ title: t('mail.list.noSubject') });
    expect(emailRef('a1', 'M1')).toEqual({ kind: 'mail.email', id: 'M1', accountId: 'a1' });
  });

  it('titles the rows with the subjects the engine has loaded', async () => {
    fake.put('Email', [{ id: 'M1', threadId: 'T1', mailboxIds: {}, keywords: {}, subject: 'The plan' }]);
    const key = rowKey(fake.accountId, 'M1');
    expect(subjectsKey([key])).toBe('');
    await loadRecords<Email>(whereOf(fake.accountId, 'Email'), ['M1'], ['subject']);
    expect(titledRefs([key])).toEqual([{ kind: 'mail.email', id: 'M1', accountId: fake.accountId, title: 'The plan' }]);
    expect(subjectsKey([key])).toBe('The plan');
    // A big selection ("select all") goes without titles.
    const many = Array.from({ length: 101 }, (_, at) => rowKey('a1', `E${at}`));
    expect(selectionRefs(many)[0]).toEqual({ kind: 'mail.email', id: 'E0', accountId: 'a1' });
    expect(subjectsKey(many)).toBe('');
  });
});

describe('Add to list in Mail', () => {
  it('is offered only once Lists has it, and only for one email', () => {
    const one: ActionContext = { ...actionContext.value, selection: [emailRef('a1', 'M1', 'The plan')] };
    expect(elsewhereEntries(one)).toEqual([]);
    unregister = registerActions([addTo]);
    expect(ids(elsewhereEntries(one))).toEqual(['lists.addTo']);
    expect(entry(elsewhereEntries(one), 'lists.addTo')?.label).toBe(t('lists.addTo.label'));
    expect(elsewhereEntries({ ...one, selection: [emailRef('a1', 'M1'), emailRef('a1', 'M2')] })).toEqual([]);
    expect(elsewhereEntries({ ...one, selection: [{ kind: 'mail.thread', id: 'T1', accountId: 'a1' }] })).toEqual([]);
  });

  it('loads Lists’ actions for people who may use Lists, and not for others', async () => {
    const Probe = () => {
      useElsewhere();
      return null;
    };
    const restore = setSectionLookup(() => undefined);
    render(<Probe />);
    await settle();
    expect(getAction('lists.addTo')).toBeUndefined();
    restore();
    cleanup();

    const lists = { id: 'lists', actions: () => Promise.resolve([addTo]) } as unknown as SectionManifest;
    const lookup = vi.fn((id: string) => (id === 'lists' ? lists : undefined));
    const back = setSectionLookup(lookup);
    render(<Probe />);
    await settle();
    back();
    expect(ELSEWHERE).toContain('lists.addTo');
    expect(lookup).toHaveBeenCalledWith('lists');
    expect(getAction('lists.addTo')).toBe(addTo);
    unregister = registerActions([addTo]); // so afterEach takes it out again
  });

  it('shows in the row menu with the Mail actions, and acts on that row', async () => {
    expect(ROW_MENU).toContain('lists.addTo');
    fake.put('Email', [{ id: 'M7', threadId: 'T7', mailboxIds: {}, keywords: {}, subject: 'Quarterly numbers' }]);
    await loadRecords<Email>(whereOf(fake.accountId, 'Email'), ['M7'], ['subject']);
    const key = rowKey(fake.accountId, 'M7');
    expect(ids(contextEntries([key]))).not.toContain('lists.addTo');
    unregister = registerActions([addTo]);
    const entries = contextEntries([key]);
    const offered = entry(entries, 'lists.addTo');
    expect(offered?.label).toBe(t('lists.addTo.label'));
    offered?.run();
    await settle();
    expect(ran.map((ctx) => ctx.selection)).toEqual([[{ kind: 'mail.email', id: 'M7', accountId: fake.accountId, title: 'Quarterly numbers' }]]);
    // Two rows: Lists takes one at a time.
    expect(ids(contextEntries([key, rowKey(fake.accountId, 'M8')]))).not.toContain('lists.addTo');
  });

  it('shows in the reader’s message menu, after "Turn into event", for that message', async () => {
    const view: MenuState = { plain: false, setPlain: () => undefined, frameDoc: { current: null }, look: { dark: null, readerView: false }, setLook: () => undefined, shown: null, set: undefined };
    const message = { id: 'M3', threadId: 'T3', mailboxIds: {}, keywords: {}, subject: 'Trip to Goa', from: [{ name: 'Ravi', email: 'ravi@corp.example' }] } as unknown as Email;
    const route = readRoute({ email: 'M3' });
    expect(ids(cardMenu(route, 'a1', message, view, () => undefined))).not.toContain('lists.addTo');
    unregister = registerActions([addTo]);
    const menu = cardMenu(route, 'a1', message, view, () => undefined);
    const order = ids(menu);
    expect(order.indexOf('lists.addTo')).toBe(order.indexOf('event') + 1);
    entry(menu, 'lists.addTo')?.run();
    await settle();
    expect(ran.at(-1)?.selection).toEqual([{ kind: 'mail.email', id: 'M3', accountId: 'a1', title: 'Trip to Goa' }]);
  });
});
