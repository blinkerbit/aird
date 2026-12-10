// The Tags screen against the engine and an in-memory Tags server: the list
// of tags and its search and right-click menu, a tag with what it's on and
// untagging with Undo, making, renaming and deleting a tag, a tag shared with
// you, an admin tag, and old /tagged/<name> links.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { resolveName } from './data/api';
import { FakeTags, nav, renderScreen, seedTags, warmUp, who } from './fixtures';
import manifest from './manifest';
import { hitsFor } from './search';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

let tags: FakeTags;

async function show(url: string) {
  const server = new FakeJmap();
  tags = new FakeTags();
  seedTags(tags);
  tags.serve(server);
  startTestEngine({ server });
  await renderScreen(url);
}

const rail = () => screen.findByRole('navigation', { name: 'Tags' });
const sent = (method: string, path: string) => tags.calls.filter((call) => call.method === method && call.path === path);

describe('tags screen', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    who.admin = false;
    toasts.value = [];
  });
  afterEach(() => {
    cleanup();
    stopEngine();
  });

  it('lists your tags, the ones shared with you and the admin’s, finds one, and has a right-click menu', async () => {
    expect(manifest.routes.map((route) => route.path)).toEqual(['/tags', '/tagged/:name+']);
    await show('/tags');
    expect(screen.getByRole('heading', { level: 1, name: 'Tags' })).toBeTruthy();
    const list = await rail();
    const family = await within(list).findByRole('link', { name: /Family/ });
    expect(family.textContent).toContain('4 items · shared with 1 person');
    expect(within(list).getByRole('link', { name: /Work/ }).textContent).toContain('Nothing yet');
    expect(within(list).getByRole('link', { name: /Trip/ }).textContent).toContain('From ben');
    expect(within(list).getByRole('link', { name: /photos/ }).getAttribute('href')).toBe('/tags?abac=photos');
    expect(screen.getByText('Pick a tag')).toBeTruthy();

    const find = within(list).getByRole('searchbox', { name: 'Find a tag' });
    fireEvent.input(find, { target: { value: 'wor' } });
    await waitFor(() => expect(within(list).queryByRole('link', { name: /Family/ })).toBeNull());
    expect(within(list).getByRole('link', { name: /Work/ })).toBeTruthy();
    fireEvent.input(find, { target: { value: 'zzz' } });
    expect(await within(list).findByText('No tags match “zzz”.')).toBeTruthy();
    fireEvent.input(find, { target: { value: '' } });

    fireEvent.contextMenu(await within(list).findByRole('link', { name: /Family/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Share with people' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit tag' });
    expect(within(dialog).getByText('ben')).toBeTruthy();
  });

  it('opens a tag with what it’s on, and untags a file with Undo', async () => {
    await show('/tags?tag=1');
    const view = await screen.findByRole('article');
    expect(await within(view).findByRole('link', { name: 'Dinner?' })).toBeTruthy();
    expect(within(view).getByText('Shared with ben. They can open and change everything with this tag.')).toBeTruthy();
    const counts = within(view).getByRole('list', { name: 'What it’s on' }).textContent ?? '';
    for (const count of ['1 file', '1 folder', '1 poll', '1 list']) expect(counts).toContain(count);
    expect(within(view).getByRole('link', { name: 'Photos' }).getAttribute('href')).toBe('/files/Photos/');
    expect(within(view).getByRole('link', { name: 'Groceries' }).getAttribute('href')).toBe('/lists?id=l1');
    expect(within(view).getByText('No longer exists')).toBeTruthy();

    fireEvent.click(within(view).getByRole('button', { name: 'Remove the tag from plan.pdf' }));
    await waitFor(() => expect(sent('DELETE', '/api/next/tags/1/items')[0]?.query).toEqual({ kind: 'file', key: 'old/plan.pdf' }));
    await waitFor(() => expect(within(view).queryByText('plan.pdf')).toBeNull());
    expect(await screen.findByText('Removed the tag from plan.pdf.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(sent('POST', '/api/user-tags/1/links')[0]?.body).toEqual({ kind: 'file', resource_key: 'old/plan.pdf' }));
  });

  it('makes a tag with a colour and a person, and catches a name you already use', async () => {
    await show('/tags');
    await within(await rail()).findByRole('link', { name: /Family/ });
    fireEvent.click(screen.getByRole('button', { name: 'New tag' }));
    const dialog = await screen.findByRole('dialog', { name: 'New tag' });
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    fireEvent.input(name, { target: { value: 'FAMILY' } });
    expect(within(dialog).getAllByText('You already have a tag called “FAMILY”.').length).toBeGreaterThan(0);
    fireEvent.input(name, { target: { value: '  Book   club ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Green' }));
    const box = within(dialog).getByRole('combobox', { name: 'People' });
    fireEvent.focus(box);
    fireEvent.input(box, { target: { value: 'cle' } });
    fireEvent.click(await screen.findByRole('option', { name: /Cleo Chen/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make tag' }));
    await waitFor(() => expect(sent('POST', '/api/next/tags')[0]?.body).toEqual({ name: 'Book club', color: 'green', people: ['cleo'] }));
    await waitFor(() => expect(nav.urls).toContain('/tags?tag=10'));
    expect(await screen.findByText('Made the tag “Book club”.')).toBeTruthy();
    expect(await within(await rail()).findByRole('link', { name: /Book club/ })).toBeTruthy();
  });

  it('renames a tag, then deletes it after asking', async () => {
    await show('/tags?tag=2');
    const view = await screen.findByRole('article');
    expect(await within(view).findByText('Nothing has this tag yet')).toBeTruthy();
    fireEvent.click(within(view).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit tag' });
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Office' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('PATCH', '/api/next/tags/2')[0]?.body).toEqual({ name: 'Office' }));
    expect(await within(view).findByText('Office')).toBeTruthy();

    fireEvent.click(within(view).getByRole('button', { name: 'More for this tag' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete tag' }));
    const confirm = await screen.findByRole('dialog', { name: 'Delete “Office”?' });
    expect(within(confirm).getByText('It isn’t on anything yet.')).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete tag' }));
    await waitFor(() => expect(sent('DELETE', '/api/next/tags/2')).toHaveLength(1));
    await waitFor(() => expect(nav.urls).toContain('/tags'));
    expect(await screen.findByText('Deleted the tag “Office”.')).toBeTruthy();
  });

  it('opens an old /tagged link to a tag shared with you, without ways to change it', async () => {
    await show('/tagged/Trip');
    await waitFor(() => expect(nav.urls).toContain('/tags?tag=7'));
    const view = await screen.findByRole('article');
    expect(await within(view).findByText('Shared with you by ben. You can open and change everything with this tag.')).toBeTruthy();
    expect(within(view).getByRole('link', { name: 'trip.txt' }).getAttribute('href')).toBe('/files/@ben/trip.txt');
    expect(within(view).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(view).queryByRole('button', { name: /Remove the tag/ })).toBeNull();
  });

  it('opens an admin tag, and offers to make a tag nobody has', async () => {
    who.admin = true;
    await show('/tagged/photos');
    await waitFor(() => expect(nav.urls).toContain('/tags?abac=photos'));
    const view = await screen.findByRole('article');
    expect((await within(view).findByRole('link', { name: 'beach.jpg' })).getAttribute('href')).toBe('/files/Photos/beach.jpg');
    expect(within(view).getByRole('link', { name: 'Manage admin tags' }).getAttribute('href')).toBe('/admin/tags');

    nav.to?.('/tagged/Book%20club');
    expect(await screen.findByText('No tag called “Book club”')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make “Book club”' }));
    const dialog = await screen.findByRole('dialog', { name: 'New tag' });
    expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Book club');
  });
});

describe('tag names and search', () => {
  it('finds a tag by name the way old links wrote it', () => {
    const fake = new FakeTags();
    seedTags(fake);
    fake.tags = [...fake.tags, { ...fake.tags[1]!, id: 3, name: 'Book club' }];
    const overview = fake.overview();
    expect(resolveName(overview, 'family')).toBe('/tags?tag=1');
    expect(resolveName(overview, 'Book+club')).toBe('/tags?tag=3');
    expect(resolveName(overview, 'Trip (ben)')).toBe('/tags?tag=7');
    expect(resolveName(overview, 'PHOTOS')).toBe('/tags?abac=photos');
    expect(resolveName(overview, 'nope')).toBeNull();

    expect(hitsFor(overview, 'fam', 5).map((hit) => [hit.title, hit.ref.url])).toEqual([['Family', '/tags?tag=1']]);
    const hits = hitsFor(overview, 'p', 5);
    // A name that starts with the text comes first.
    expect(hits.map((hit) => hit.ref.id)).toEqual(['abac:photos', '7']);
    expect(hitsFor(overview, ' ', 5)).toEqual([]);
  });
});
