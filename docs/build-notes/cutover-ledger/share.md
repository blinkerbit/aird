# Cutover ledger: Share and P2P

Every break or loss this area's rebuild causes. The format is in
[../cutover-ledger.md](../cutover-ledger.md).

Kept as they were, so no client needs an update: `/share/create`,
`/share/update`, `/share/revoke`, `/share/list`, `/api/users/search` (the
Android app), `/shared/<id>`, `/shared/<id>/verify` (JSON `{token}` in,
`{success}` or `{error}` out, with the same status codes),
`/shared/<id>/file/<path>`, the first `<script id="files-json">` block of a
share's page (aird-cli), and the `/p2p` page with its `/p2p/signal` messages
(an old page and a new page can still send to each other).

### Sharing straight from a cloud drive
- **What changes:** the old `/share` page had a Cloud tab: you picked files
  from a connected cloud drive, and Aird copied them into the share. The new
  page shares only files in your Aird Files.
- **Who is affected:** people who shared from a connected cloud drive.
- **Data:** carried over. Shares made from cloud copies keep their copies and
  keep working. `/share/create` still accepts cloud entries, so scripts that
  send them are unaffected.
- **To port by hand:** nothing. To share a cloud file now, copy it into Files
  first, then share it.

### Received no longer lists everyone's public links
- **What changes:** the old Received list (`/share`, and `/library` before
  it) showed every share on the server that named nobody. That included other
  people's public links and code links, so everyone saw everyone's. Received
  now lists only shares that name you (to open or to edit), next to the
  files people sent you in chat and email.
- **Who is affected:** everyone. Links that were never meant for you no longer
  appear.
- **Data:** nothing stored. Tags people put on received items stay on them
  (same `library_tags` rows and item keys).
- **To port by hand:** nothing. To keep a public link someone sent you, ask
  them to add you to the share by name.

### GitLab panel on shared pages
- **What changes:** with GitLab turned on, a share's page (`/shared/<id>`)
  showed the GitLab strip and panel for the shared folder. The new guest page
  doesn't. Guests could not use it anyway, because it needs a signed-in
  person.
- **Who is affected:** signed-in people with GitLab who opened shared links.
- **Data:** nothing stored. GitLab issues and links are untouched.
- **To port by hand:** nothing.

### Shared files open in a preview, not the old file viewer
- **What changes:** clicking a file on a share's page opened the old file
  viewer, which needs a signed-in person and broke for guests. Now pictures,
  video and sound open in a preview over the list. PDFs and text open as they
  are in a new tab. Everything else downloads. Markdown and code show as plain
  text, without the old viewer's formatting. A shared file in Received opens
  its share's page the same way.
- **Who is affected:** everyone who opens shared links.
- **Data:** nothing stored. File URLs are unchanged (`?download=1`,
  `?mode=raw`).
- **To port by hand:** nothing.

### No "already shared" marks when picking files
- **What changes:** the old page's file picker marked files that were already
  in one of your shares. The new picker is the app's common one, without
  marks. Your list of shares can now be filtered to one file or folder
  (`/share?path=…`, shown as "Shares of …"), and Add to a share… adds files
  to a share you already have.
- **Who is affected:** people who make shares.
- **Data:** nothing stored.
- **To port by hand:** nothing.

### The Share page's layout
- **What changes:** the old page's modals and popups are gone. `/share` now
  has two tabs, Shared by me and Received. A share opens beside the list on
  wide screens and on its own page on phones (`/share?id=<id>`), with its
  link, code, who can open it, its files, and Stop sharing. New shares are
  made in one dialog, which ends with the link and code ready to copy. Old
  bookmarks to `/share` still work.
- **Who is affected:** everyone who shares files.
- **Data:** nothing stored.
- **To port by hand:** nothing.

### P2P: no STUN server chooser
- **What changes:** the old P2P page let you pick one STUN server (Google,
  Mozilla, OpenSTUN, BlackBerry or Framasoft) and reconnect with it. The new
  page always uses several (Google, Cloudflare and Framasoft) together, and
  has a Reconnect button for a stuck link.
- **Who is affected:** people on networks where only one of the old choices
  worked.
- **Data:** nothing stored (the old choice was never saved).
- **To port by hand:** nothing.

### P2P: the debug panel
- **What changes:** the old page had a debug panel with a running log of
  connection states. The new page has Connection details: a short, plain log
  of what happened (connected, file asked for, file sent, link lost), and
  problems shown as messages with a next step.
- **Who is affected:** people who read the old panel to debug a transfer.
- **Data:** nothing stored.
- **To port by hand:** nothing.

### P2P rooms live in the database
- **What changes:** a P2P room lived in the memory of one Aird worker, so two
  people who landed on different workers couldn't connect, and rooms were
  never cleaned up. Rooms now live in the database, messages go to whichever
  worker holds each person, and empty or old rooms are cleaned up. New room
  codes are shorter (43 characters instead of 86).
- **Who is affected:** anyone sending or receiving at the moment of the
  deploy.
- **Data:** not carried over. A room is only alive while its two pages are
  open, and every restart already ended them.
- **To port by hand:** nothing. A sender whose transfer was cut makes a new
  link.
