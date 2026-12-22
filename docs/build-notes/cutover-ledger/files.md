# Cutover ledger: Files

Every break or loss this area's rebuild causes. The format is in
[../cutover-ledger.md](../cutover-ledger.md).

Covers the Files section (browse, view, edit, transfers, OneDrive actions) and
the GitLab page. The full item-by-item list is in
[web/features/files.yml](../../../web/features/files.yml) and
[web/features/gitlab.yml](../../../web/features/gitlab.yml).

**Clients are not affected.** The Android app (`/api/files/*`,
`/files/*?download=1`, `/upload`, `/api/upload/range/*`, `/mkdir`, `/delete`),
aird-cli (`/api/bulk/ticket`, `/ws/bulk`), the PWA start page
(`/static/pwa-shell.html` → `/files/`) and the deep links `/gitlab?path=` and
`/search?path=` keep working: the server routes they use are unchanged. Nothing
below needs a client update.

### Dot files are hidden until asked for
- **What changes:** the old Browse page listed every dot file (it hid only
  Aird's own staging names). The new list hides names that start with "." and
  says "Show N hidden items"; "Show hidden files" in the folder menu shows them,
  remembered per device.
- **Who is affected:** people who keep dot files in their folders.
- **Data:** nothing stored changes.
- **To port by hand:** nothing.

### Choices kept in the browser start over
- **What changes:** the old pages kept these in the browser, and the new app
  doesn't read them: localStorage `aird-browse-layout` (list or grid),
  `aird-browse-file-view` (compact list), `aird.tags.recent` (recent tags in the
  tag popover), `aird.tags.autoColor` (colour new tags automatically);
  sessionStorage `aird_browse_col_widths_v2` (column widths),
  `aird-browse-type-filter` (the type filter), `aird_browse_selections` (the
  selection). The new app keeps its choices as settings (`files.view`,
  `files.sort`, `files.hidden`, `files.lineNumbers`, `files.wrap`), and the type
  filter is in the URL as before (`?type=&ext=`).
- **Who is affected:** everyone who changed them, once per device. Someone who
  chose the grid sees the list until they pick the grid again.
- **Data:** not carried over (per-device preferences only).
- **To port by hand:** nothing.

### No column resizing and no compact list
- **What changes:** columns could be dragged wider (mouse only, kept per tab),
  and a button hid size, date and tags. Columns now have fixed widths that fit
  the screen, and narrow screens get two-line rows instead.
- **Who is affected:** desktop users who resized columns or used the compact
  list.
- **Data:** none.
- **To port by hand:** nothing.

### On a phone, a tap opens the file instead of an action sheet
- **What changes:** tapping a file on a phone opened a bottom sheet of actions.
  Now a tap opens the file's page (view, play, download, open as text); its
  actions are in the ⋯ menu there and on the row.
- **Who is affected:** phone users.
- **Data:** none.
- **To port by hand:** nothing.

### A selection belongs to one folder
- **What changes:** the old selection was kept in sessionStorage across folders
  and reloads, a drawer listed it, and Delete or Download acted on items from
  other folders too. Now ticks belong to the folder shown: opening another
  folder or reloading clears them, and there is no drawer.
- **Who is affected:** people who gathered files from several folders before
  acting on them.
- **Data:** the old selection key is not read (see above).
- **To port by hand:** nothing; act on each folder in turn.

### Delete has Undo instead of a confirm, and reaches the server 8 s later
- **What changes:** the old page asked "Delete N item(s)? This cannot be
  undone." Now items leave the list at once with Undo, and `/delete` is sent
  when the 8 s Undo runs out (at once if the page is hidden, as a beacon if it
  closes). Until then other clients (the Android app, another tab) still see
  the item. There is still no trash on the server.
- **Who is affected:** everyone.
- **Data:** none.
- **To port by hand:** nothing.

### Admin tagging and shares by tag are no longer in Files
- **What changes:** admins had "🏷 Tag selected files" and "📤 Share files by
  tag…" on the Browse page. Files now edits only each person's own tags
  (`/api/user-tags`), for everyone and for any number of items; it no longer
  offers admin tagging or making a share of everything with a tag.
- **Who is affected:** admins.
- **Data:** existing tags and shares by tag stay on the server and keep
  working.
- **To port by hand:** admins tag from Admin, and make shares by tag from the
  Share section if its create dialog offers them (Share's ledger says).

### Tag colours can't be set from Files
- **What changes:** each chip in the old tag popover had a colour swatch
  (`PATCH /api/user-tags/<id>`), a new tag could get a colour when made, and
  `aird.tags.autoColor` coloured new tags automatically. Chips still show their
  colours, but Files no longer sets or changes them, and tags made in Files have
  no colour.
- **Who is affected:** people who colour their tags.
- **Data:** stored colours are kept and still shown.
- **To port by hand:** give tag colours a home where tags are managed (the Tags
  area).

### A tag chip no longer opens the /tagged page
- **What changes:** Ctrl+click on a tag chip opened `/tagged/<tag>`. A click now
  filters the folder by that tag (`?tag=`); Files no longer links to `/tagged`.
- **Who is affected:** people who used Ctrl+click on chips.
- **Data:** none.
- **To port by hand:** nothing (the `/tagged` page itself isn't Files').

### The text page has no inline editor
- **What changes:** `/files/<file>?open_editor=True` opened an editor inside the
  text page (its Save button was never shown). Editing is now only the editor
  page, `/edit/<path>`; `open_editor` is ignored and the link opens the text
  page.
- **Who is affected:** anyone holding such a link.
- **Data:** none.
- **To port by hand:** nothing.

### Only UTF-8 files open for editing
- **What changes:** the old editor opened any text file. The new one keeps a
  file's Windows line endings and byte order mark, but a file that isn't valid
  UTF-8 opens read-only, because saving it as UTF-8 would damage it. The text
  page still shows such files in their encoding.
- **Who is affected:** people who edited Windows-1252, Latin-1 or UTF-16 text in
  the browser.
- **Data:** none.
- **To port by hand:** nothing; such files are edited outside Aird.

### Keyboard shortcuts changed
- **What changes:** New folder is Shift+N (was `n`); `/` (which did nothing) is
  gone; `?` opens the shell's help, which lists every action's keys, instead of
  a Files overlay. New keys: `e` edit, F2 rename, `m` move, `s` star, `i`
  details, `#` delete, Backspace or Alt+↑ up a folder, Shift+R refresh. `t`
  (tags) now works on any number of items.
- **Who is affected:** keyboard users.
- **Data:** none.
- **To port by hand:** nothing.

### Sharing dialogs are the Share section's
- **What changes:** Files had its own dialogs to create a share, add to one,
  and see a share's link, people and token with Revoke. Now "Share…", "Add to a
  share…" and "Show links…" (on a shared item) open the Share section's own
  dialogs, offered once its code has loaded; "Show links…" lists the links the
  item is in and stops sharing one. Details says whether the item is shared and
  links to `/share?path=<path>`.
- **Who is affected:** people who shared from Files.
- **Data:** none; shares are unchanged.
- **To port by hand:** nothing.

### A zip of several items is named after their folder
- **What changes:** the old page named a zip of several items
  `aird-download.zip`. Now it is `<folder name>.zip` (`files.zip` at the top).
  One item is still `<name>.zip`.
- **Who is affected:** anyone who relied on the old name.
- **Data:** none.
- **To port by hand:** nothing.

### GitLab: the Browse page's ticket panel moved to the GitLab page
- **What changes:** the Browse page had a "Related GitLab tickets" panel with
  Refresh. The GitLab page's Overview now lists the folder's files with their
  tickets (and the Files tab counts them); Files links there with "GitLab for
  this folder" (`/gitlab?path=`).
- **Who is affected:** people with `gitlab_integration` on.
- **Data:** none.
- **To port by hand:** nothing.

### GitLab: viewer mode and its browser keys are gone
- **What changes:** a "viewer mode" kept a GitLab token in localStorage
  (`aird.gitlab.token.<host>`) and called GitLab through a loopback bridge
  (`aird.gitlab.bridge`) that answered any website. It was unreachable and
  unsafe. The new GitLab page keeps nothing in the browser: a person's token is
  saved on the server (`PUT /api/gitlab/token`, encrypted per account).
- **Who is affected:** nobody could reach viewer mode; anyone with leftover keys
  in their browser.
- **Data:** tokens in localStorage are not read or carried over.
- **To port by hand:** add the token again with "Add GitLab token" on the GitLab
  page.

### When the old scripts are deleted: the share page still uses old GitLab code
- **What changes:** nothing yet. With GitLab on, the public share page
  (`aird/templates/shared_list.html`) loads the old `js/gitlab-boot.js` (which
  starts `js/gitlab.js`) and `css/gitlab.css` for its GitLab strip and panel.
  The new GitLab page doesn't replace them there. Deleting the old GitLab files
  breaks that strip.
- **Who is affected:** visitors of shares when `gitlab_integration` is on.
- **Data:** none.
- **To port by hand:** when the old scripts go, the share page's owner (Share)
  drops or rebuilds its GitLab strip.
