# Cutover ledger: Lists, Polls, Tags and Search

Every break or loss this area's rebuild causes. The format is in
[../cutover-ledger.md](../cutover-ledger.md).

## Lists

### Old Lists browser data
- **What changes:** the old Lists page kept unsent edits in IndexedDB
  (`aird-list-blocks`) and its preferences in localStorage (`aird-list-actor`,
  `aird-list-pins`, `aird-lists-meta`, `aird-add-type:<listId>`). The new
  screen reads them once, on the first visit in that browser: unsent edits are
  sent, pinned lists become the account setting `lists.pinned`, then all of it
  is deleted.
- **Who is affected:** people who used the old Lists page in a browser, above
  all anyone with edits that never reached the server (offline, or the old
  page's sync bugs).
- **Data:** carried over by `aird/static/js/collab/blocks/migrate.js` (called
  from `web/src/apps/lists/data/migrate.ts`): each list's pending ops go to the
  old `POST /api/lists/<id>/sync`, which ignores ops it already has. Tested by
  `web/src/lib/legacy/lists/migrate.test.ts` and the e2e "edits the old page
  never sent reach the server on the first visit". Not carried over: edits to
  lists that are gone or no longer editable (the screen says how many were
  lost), the rail-collapse preference (`aird-lists-meta`), the last line kind
  used per list (`aird-add-type:*`), and pinned tags (next entry). If the
  server can't be reached, nothing is deleted and it tries on the next visit.
- **To port by hand:** nothing.

### Pinned tags
- **What changes:** the old rail could pin line tags, which then toggled a tag
  filter on the open list. The new screen has no pinned tags; Find offers the
  tags used in the open list as filters.
- **Who is affected:** people who pinned tags on the old Lists page.
- **Data:** not carried over (the `tags` part of `aird-list-pins` is deleted
  with the rest).
- **To port by hand:** nothing; pick the tag in Find.

### Lists page redesign
- **What changes:**
  - No board of list cards per group: groups are sections of the rail, and a
    group's menu has New list here, Settings and Remove.
  - No how-to popover: every line action is in the line's menu with its
    shortcut, and phones get a key bar.
  - No select mode (acting on several lines at once) and no swipe-to-indent or
    swipe-to-delete; actions are per line.
  - The tag filter has no AND/OR switch: one tag at a time, from Find.
  - Details of a list or a line are a dialog, not a third pane, and the rail
    can't be hidden (the collapse buttons and Ctrl/Cmd+\ are gone).
  - Joining lines (Backspace at the start, Delete at the end) refuses to join
    away a line that has notes, people or meetings, and says why.
- **Who is affected:** everyone who uses Lists.
- **Data:** nothing stored is lost (see "Old Lists browser data" for the
  preferences).
- **To port by hand:** nothing.

### List short names
- **What changes:** the new screen can't set or change a list's short name
  (the chat `#token`). Lists keep the short names they have, and chat still
  finds lists by short name or by title; new lists have none.
- **Who is affected:** people who type `#short-name` in chat for new lists.
- **Data:** carried over (the `slug` column is kept and read).
- **To port by hand:** nothing; a short-name field could be added to the list
  settings later.

### Line notifications
- **What changes:** changing a list notifies its people with "Updated the
  list", as before. Editing lines sends no notification, as with the old
  editor's sync; the old REST-only "Added an item", "Checked an item" and
  similar notices are no longer sent, because the new screen doesn't use those
  routes.
- **Who is affected:** people on shared lists who relied on per-line notices.
- **Data:** nothing stored.
- **To port by hand:** nothing.

## Polls

### Who can edit a poll
- **What changes:** the old API let people on a tag linked to a poll edit its
  question and options. Now only the organizer edits, closes, reopens or
  deletes a poll; everyone who can see it can vote.
- **Who is affected:** people who edited polls they were tagged into.
- **Data:** nothing stored.
- **To port by hand:** nothing.

### Poll edits keep votes
- **What changes:** editing a poll used to wipe every vote. Now votes on the
  options that stay (renamed ones too) are kept, the question can change, and
  switching to single choice clears only the votes of people who picked more
  than one. The dialog says what an edit will clear. Counts show voters, not
  picks. The old `/api/polls` routes (foundation's) still wipe votes on edit.
- **Who is affected:** poll organizers and voters.
- **Data:** nothing lost; more votes survive an edit.
- **To port by hand:** nothing.

## Tags

### Tag colours
- **What changes:** tags could have any `#rrggbb` colour. The new web app
  shows the theme's 15 tag colours: a stored colour shows as the nearest one,
  and choosing a colour stores that theme colour's hex, so old pages still
  read it. The cross-tab colour broadcast (`aird.tag-color.v1`) is gone.
- **Who is affected:** people who picked custom colours.
- **Data:** carried over (the stored hex is unchanged until the person picks a
  new colour).
- **To port by hand:** nothing.

### Tagged page
- **What changes:** `/tagged/<name>` is now part of the Tags screen: it opens
  the tag of that name (yours, one shared with you, or an admin tag). A linked
  folder is listed once, as a folder, instead of every file under it; rows
  have no Download button (Files has it); the owner can untag things there.
  "Shared with me" lists tags you are on with everything you can open, not
  only file links. It needs the Tags section switched on for the person.
- **Who is affected:** everyone who opens tags; links from Files, chips, the
  admin and profile pages.
- **Data:** nothing stored.
- **To port by hand:** nothing.

### Admin tags page
- **What changes:** `/admin/tags` (ABAC tag rules, export/import, rename,
  colours) is not rebuilt by the Tags section: next/account's admin console
  has a Tags page at the same address (route `/admin/:page`, on
  `/admin/api/abac/tags`). The Tags screen links admins to it from an admin
  tag. No loss once next/account is merged; until then the link opens the old
  page, so the old page must not be deleted before it.
- **Who is affected:** admins.
- **Data:** nothing stored (the rules stay in `resource_tags`).
- **To port by hand:** nothing.

## Search

### Search page changes
- **What changes:**
  - Without a pattern, search looks in every file (`**/*`), not only `.txt`
    files; `/search?path=<folder>` looks in every file under the folder.
  - The quick patterns are now ones the server can match (All files, .txt,
    .md, CSV, .log, Python, JavaScript); the old `*.js,*.ts`, `!node_modules`
    and `*.{md,txt,log}` never matched anything.
  - No Clear button: a new search replaces the results, and the address holds
    the search (`?q=&mode=&pattern=`).
  - Hits open in the same tab; Back returns to the results.
  - A search stops itself at 5,000 matches, long lines are cut around the
    match, and results come in pages.
- **Who is affected:** everyone who uses Super search.
- **Data:** nothing stored.
- **To port by hand:** nothing.
