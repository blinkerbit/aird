import { describe, expect, it } from 'vitest';
import { safePath, toItem, type NotificationItem } from './api';
import { actorNames, dayOf, groupByDay, kindIcon, kindLabel, muteTarget, whenText } from './format';
import { appendOlder, firstPage, mergeFresh, withoutRead, withRead } from './listing';

// 19 Dec 2026, 15:00 local time.
const NOW = new Date(2026, 11, 19, 15, 0).getTime();
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function item(id: string, updatedAt: number, fields: Partial<NotificationItem> = {}): NotificationItem {
  return { id, kind: 'list.changes', group: `list:${id}`, actors: [], actorCount: 0, count: 1, title: id, body: '', url: '/lists', createdAt: updatedAt, updatedAt, readAt: null, ...fields };
}

describe('day groups', () => {
  it('puts items in Today, Yesterday and Earlier by their last update, newest first', () => {
    expect(dayOf(at(19, 0, 0), NOW)).toBe('today');
    expect(dayOf(at(18, 23, 59), NOW)).toBe('yesterday');
    expect(dayOf(at(18, 0, 0), NOW)).toBe('yesterday');
    expect(dayOf(at(17, 23, 59), NOW)).toBe('earlier');

    const groups = groupByDay([item('old', at(2, 9)), item('morning', at(19, 8)), item('late', at(18, 22)), item('noon', at(19, 12)), item('week', at(15, 9))], NOW);
    expect(groups.map((group) => group.day)).toEqual(['today', 'yesterday', 'earlier']);
    expect(groups.map((group) => group.items.map((one) => one.id))).toEqual([['noon', 'morning'], ['late'], ['week', 'old']]);
  });

  it('leaves out empty groups', () => {
    expect(groupByDay([item('a', at(10, 9))], NOW).map((group) => group.day)).toEqual(['earlier']);
    expect(groupByDay([], NOW)).toEqual([]);
  });

  it('says how long ago today, the time yesterday and the date before', () => {
    expect(whenText(NOW - 20_000, NOW, 'en')).toBe('Just now');
    expect(whenText(NOW - 5 * 60_000, NOW, 'en')).toMatch(/^5 min/);
    expect(whenText(NOW - 3 * 3_600_000, NOW, 'en')).toMatch(/^3 h/);
    expect(whenText(at(18, 14, 30), NOW, 'en')).toMatch(/2:30/);
    expect(whenText(at(2, 9), NOW, 'en')).toBe('Dec 2');
    expect(whenText(new Date(2025, 5, 1).getTime(), NOW, 'en')).toBe('Jun 1, 2025');
  });
});

describe('merged items', () => {
  const people = [
    { username: 'asha', name: 'Asha' },
    { username: 'ravi', name: 'Ravi' },
    { username: 'meena', name: 'Meena' },
  ];

  it('names who did it, counting everyone in the group', () => {
    expect(actorNames({ actors: people.slice(0, 1), actorCount: 1 })).toBe('Asha');
    expect(actorNames({ actors: people.slice(0, 2), actorCount: 2 })).toBe('Asha and Ravi');
    expect(actorNames({ actors: people, actorCount: 3 })).toBe('Asha, Ravi and Meena');
    expect(actorNames({ actors: people, actorCount: 7 })).toBe('Asha, Ravi and 5 others');
    expect(actorNames({ actors: people.slice(0, 1), actorCount: 2 })).toBe('Asha and 1 other');
    expect(actorNames({ actors: [], actorCount: 0 })).toBe('');
  });

  it('reads the server shape defensively', () => {
    const read = toItem({ id: 'n_1', kind: 'list.changes', actors: [{ username: 'asha', name: 'Asha' }, { nope: 1 }], actorCount: 0, count: 0, url: 'https://evil.test/x', createdAt: 5 });
    expect(read).toMatchObject({ id: 'n_1', actors: [{ username: 'asha', name: 'Asha' }], actorCount: 1, count: 1, url: '/notifications', updatedAt: 5, readAt: null });
    expect(toItem({ kind: 'mention' })).toBeNull();
    expect(safePath('/lists?id=1')).toBe('/lists?id=1');
    expect(safePath('//evil.test')).toBe('/notifications');
    expect(safePath('javascript:alert(1)')).toBe('/notifications');
  });
});

describe('kinds', () => {
  it('has an icon per kind and the bell for kinds it does not know', () => {
    expect(kindIcon('list.changes')).toBe('list-checks');
    expect(kindIcon('mention')).toBe('at-sign');
    expect(kindIcon('call.missed')).toBe('phone');
    expect(kindIcon('poll.votes')).toBe('vote');
    expect(kindIcon('blink.reply')).toBe('bell');
    expect(kindIcon('toString')).toBe('bell');
  });

  it('knows the Planner kinds: their icons, names and what muting them names', () => {
    const kinds = ['list.assigned', 'list.taken', 'list.status', 'list.comment', 'list.overdue', 'planner.digest', 'poll.closing', 'poll.remind', 'poll.decided'];
    expect(kinds.map(kindIcon)).toEqual(['user-plus', 'user', 'circle-check', 'message', 'circle-alert', 'sun', 'clock', 'bell', 'flag']);
    expect(kinds.map(kindLabel)).toEqual(['Task assigned', 'Task taken', 'Task status', 'Task comment', 'Task overdue', 'Your day', 'Poll closing soon', 'Vote reminder', 'Poll decided']);
    expect(kinds.map(muteTarget)).toEqual(['list', 'list', 'list', 'list', 'list', 'other', 'poll', 'poll', 'poll']);
    expect(kindLabel('list.changes')).toBe('');
  });

  it('names what muting turns off', () => {
    expect(muteTarget('list.reminder')).toBe('list');
    expect(muteTarget('meet.started')).toBe('meeting');
    expect(muteTarget('share')).toBe('other');
  });
});

describe('listing', () => {
  it('folds a fresh first page above the older pages already shown', () => {
    const shown = appendOlder(firstPage({ items: [item('b', 40), item('c', 30)], unread: 0, next: 'c2' }), { items: [item('d', 20), item('e', 10)], unread: 0, next: 'c4' });
    expect(shown.items.map((one) => one.id)).toEqual(['b', 'c', 'd', 'e']);
    // 'a' is new, 'd' was updated and moved up: the older items shown stay below them.
    const fresh = mergeFresh(shown, { items: [item('a', 50), item('d', 45)], unread: 2, next: 'c2' });
    expect(fresh.items.map((one) => one.id)).toEqual(['a', 'd', 'b', 'c', 'e']);
    // 'b' went away (newer than the fresh page's last item, yet not on it): it goes from the list too.
    const gone = mergeFresh(shown, { items: [item('a', 50), item('c', 30)], unread: 1, next: 'c2' });
    expect(gone.items.map((one) => one.id)).toEqual(['a', 'c', 'd', 'e']);
    expect(fresh.next).toBe('c4');
    // Only the first page was shown: the fresh one replaces it.
    expect(mergeFresh(firstPage({ items: [item('b', 40)], unread: 0, next: null }), { items: [item('a', 50), item('b', 40)], unread: 1, next: null }).items.map((one) => one.id)).toEqual(['a', 'b']);
  });

  it('marks read and puts it back', () => {
    const shown = firstPage({ items: [item('a', 2), item('b', 1, { readAt: 1 })], unread: 1, next: null });
    const read = withRead(shown, 'all', 99);
    expect(read.items.map((one) => one.readAt)).toEqual([99, 1]);
    expect(withoutRead(read, 99).items.map((one) => one.readAt)).toEqual([null, 1]);
  });
});
