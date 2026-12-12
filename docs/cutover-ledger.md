# Cutover ledger

Moving everyone to the new web app and deleting the old UI is allowed to break
things or lose data, as long as every break is written down here first. All
users know the update is coming. Whatever can't be carried over to the new
design, a person ports later from these notes. The merge window refuses a
branch whose breaks aren't recorded, and the whole ledger is reviewed as one
list before the production deploy.

## Where entries go

Each area writes only its own file, which the ownership check enforces
(`web/OWNERS.json`). Never edit another area's file or this index:

| Area | File | Owner |
|---|---|---|
| Files: browse, view, edit, transfers, GitLab, OneDrive | [cutover-ledger/files.md](cutover-ledger/files.md) | `files` |
| Share and P2P | [cutover-ledger/share.md](cutover-ledger/share.md) | `files` |
| Lists, Polls, Tags and Search | [cutover-ledger/lists.md](cutover-ledger/lists.md) | `lists` |
| Profile, Admin and Help | [cutover-ledger/account.md](cutover-ledger/account.md) | `account` |
| Everything else: the switch, Bulwark, the old pages, the edge | this file, below | `foundation` |

## Entry format

One entry per break, in this shape:

```markdown
### <short name of what breaks>
- **What changes:** what someone could do or had stored before, and what is
  different now.
- **Who is affected:** everyone, admins, people who used X, or a client (the
  Android app, aird-cli, an outside link).
- **Data:** carried over by <migration, file and how it was tested>, or not
  carried over.
- **To port by hand:** what a person would have to do (only when the data is
  not carried over), or "nothing".
```

A client contract break (Android, aird-cli, the service worker, a fixed link)
also names the client update it needs. Those updates are a human follow-up.

## Foundation

### Resumable uploads paused across the deploy start over
- **What changes:** a resumable upload session used to belong to the person's
  display label ("Ana Alvarez (User)"), which two people can share. It now
  belongs to their login. A session made before the deploy no longer matches
  anyone, so an upload that was paused or interrupted then can't resume.
- **Who is affected:** anyone with an unfinished large upload at deploy time
  (the deploy restarts Aird, which interrupts uploads anyway).
- **Data:** not carried over. The half-uploaded temporary files are left to
  the usual cleanup of stale sessions.
- **To port by hand:** nothing; the person uploads the file again.

### GitLab API: token trouble answers 409 with a code, not 401
- **What changes:** `/api/gitlab/*` used to answer 401 when the person had no
  GitLab token, or when GitLab refused it, which the new app reads as "signed
  out of Aird". Those now answer 409 with `{"error", "code"}`: code
  `gitlab_token_missing` or `gitlab_token_refused`. A missing folder binding is
  404 `gitlab_no_binding`; other GitLab errors keep their 4xx status with code
  `gitlab_error`, and GitLab being down is 502 `gitlab_unavailable`. A request
  body that is too large is 413 `too_large` instead of an empty 200.
- **Who is affected:** scripts that call `/api/gitlab/*` and check for 401.
  The old GitLab page, the MCP tools, the Android app and aird-cli don't.
- **Data:** nothing stored changes.
- **To port by hand:** nothing.

### Everyone moves to the new app, and choosing the old pages ends
- **What changes:** at the switch, every section opens its new pages by
  default, the section plugins go back to everyone, and each person's choices
  of the old look for a section are cleared. Until the old UI is deleted, only
  an admin can send a section back to its old pages (for everyone). Then the
  old/new switch goes with it: `?ui=old`, the `/next` screen where people
  chose, the per-person choices and the section policies. Old addresses open
  the new pages; `?ui=old` links open the new pages too. The account menu's
  "New look" entry and the admin overview's "New web app pages" switch and
  Sections group are gone; `/api/ui-next*` and `/next` answer 404. The chat
  dock and the Mail part of Profile › Notifications show for everyone the
  plugin allows, and Mail's live updates (new-mail notices) run for everyone
  Mail is on for, not only people who had the new Mail (more live mail
  connections on the server: watch the mail bridge after the deploy).
- **Who is affected:** people who chose the old look for a section; admins
  who set section policies.
- **Data:** the choices (`next_ui_user`) are cleared at the switch. Both
  tables (`next_ui_user`, `next_ui_section`) are dropped one release after the
  old UI is deleted, with the unread `next_shell` row in `feature_flags`
  (still listed by `/api/me` and `/api/features` until then).
- **To port by hand:** nothing.

### Old page addresses answer page loads only
- **What changes:** `/admin/*`, `/profile`, `/tags`, `/tagged/*`, `/search`,
  `/share`, `/edit/*`, `/meet`, `/lists`, `/polls`, `/gitlab` and `/next` give
  the web app's page to a browser page load and 404 to other requests (they
  used to return the old HTML to any GET). A section whose plugin is off
  answers a page load with 403 and the web app's not-available view, instead
  of the old page's own refusal. If the web app's build is missing, page
  loads answer 503 (if the server started without it, its routes appear only
  after a restart). `/library` opens Share's Received list
  (`/share?view=received`); its tag saves keep working. `/invite/<token>`
  shows the standard error page with 410. Signed out, `/help` shows a small
  help page.
- **Who is affected:** scripts that fetched the old HTML, people without a
  section's plugin, operators (every deploy must ship `aird/static/app`). The
  Android app, aird-cli and the service worker are covered by the contract
  probes.
- **Data:** none.
- **To port by hand:** nothing.

### The old admin and profile forms are gone
- **What changes:** the form posts and JSON only the old pages used answer 404:
  `POST /admin`, `/admin/users/*` (including `/admin/users/delete` and
  `/admin/users/invite`), `/admin/invites`, `/admin/mailboxes`,
  `/admin/plugins`, `/admin/network-shares*`, `/admin/paths*`,
  `/admin/ldap/*`, `/admin/api/feature-flags`, `/admin/api/authentik-sso`,
  `/admin/api/onedrive/device-*`, and `POST /profile`, `/profile/mail`,
  `/profile/recovery-email`, `/profile/app-passwords`. The web app uses
  `/api/admin/*` and `/api/account/*` for all of these.
- **Who is affected:** scripts posting these forms; none are known.
- **Data:** the same tables as before.
- **To port by hand:** nothing.

### A shared file's link opens the file itself
- **What changes:** `/shared/<id>/file/<path>` showed a viewer page. It now
  redirects to `?mode=raw`, which the browser shows inline (or downloads, for
  a type it can't show). The share's own page still lists and previews its
  files. HTML, SVG and XML files opened by any `?mode=raw` link (a share's or
  Files') now open in a sandbox: they show, but their scripts don't run and
  they load nothing from elsewhere. Before, a shared HTML file's scripts ran
  as the person who opened it, signed in as them.
- **Who is affected:** guests and recipients opening one shared file by its
  link; people sharing an interactive HTML page (it still works once
  downloaded).
- **Data:** unchanged.
- **To port by hand:** nothing; a single-file view in the guest page would
  bring the viewer back.

### Chat key backup loses the classic-page fallback for OneDrive
- **What changes:** when OneDrive couldn't load, the key backup dialog offered
  the classic chat page. It now says OneDrive couldn't load; downloading the
  key file and restoring from a file still work.
- **Who is affected:** people backing their chat key up to OneDrive when
  OneDrive fails to load.
- **Data:** keys and existing backups are untouched.
- **To port by hand:** nothing; fix the OneDrive setup if it keeps failing.

### Bulwark webmail is retired
- **What changes:** since 2026-12-10 (21:39 UTC) `/webmail` and every
  address under it redirect to `/mail` on myaird.com and
  dx6si.aiccloud.online; Bulwark stopped at 21:42 UTC. Mail, folders, sender
  identities, contacts and calendars live in Stalwart and didn't move.
  Bulwark's own volume held only its admin state, an audit log and version
  checks (its per-person settings folder was empty), so nothing was imported.
  Settings Bulwark kept in each browser (layout, theme) are gone.
- **Mail filters:** they run inside Stalwart, so a Bulwark filter that was
  on keeps working after Bulwark stops. They were not moved for people:
  Stalwart's admin token sees only its own account (it lists no scripts for
  anyone else, not an error), and moving them would mean acting as each
  person. Aird Mail shows another app's filters read only under Rules (and
  on the away reply page) and offers "Bring the filters over" once; after
  that Aird's rules run and the old script is kept, switched off. Its
  message after an import that didn't take ("switch those filters off in
  that app") can't be followed any more; it shouldn't occur, because
  creating a rule switches the other script off.
- **Who is affected:** everyone who used webmail; anyone with Bulwark filters
  (unknown who).
- **Data:** Bulwark's volume (`bulwark_bulwark-data`) and container are kept
  until 2026-12-17; then the volume, the Stalwart client `bulwark-webmail`,
  the Authentik app `bulwark` and `deploy/bulwark/secrets.env` go. Backups:
  `~/backups/2026-12-10-old-ui-removal/` (Stalwart snapshot, edge config,
  `ROLLBACK-bulwark.sh`).
- **To port by hand:** nothing; each person brings their filters over from
  Mail › Rules if they had any.

### Calendar's public holidays go
- **What changes:** the new Calendar can show India's public holidays
  (national, state and optional) from data bundled with Aird
  (`aird/next/calendar/holiday_data`, `GET /api/calendar/holidays`). That data,
  its endpoint and Calendar's holiday settings are removed with the old UI:
  keeping a holiday data set up to date is outside what Aird does, and
  booking pages never used it. The sidebar loses its "Holidays in India"
  calendar, Settings loses the Holidays choice, and the few national days
  built into the app (shown when the server had no list) go too. Birthdays
  stay.
- **Who is affected:** people who turned holidays on in the new Calendar
  (before the switch, only accounts already on the new Calendar).
- **Data:** the setting `calendar.holidays` stays in each person's settings
  but is no longer read; no migration.
- **To port by hand:** nothing; subscribe to a public holiday calendar (an
  ICS feed) instead.

### The split-services layout is removed
- **What changes:** the Starlette services runtime (`aird/ms/`) and the
  layout that ran it are deleted: `deploy/Caddyfile`, `deploy/MICROSERVICES.md`,
  `start-ms.bat`, `stop-ms.bat`, and the Caddy start in `start.sh`. Aird runs
  as one process (`python -m aird`), as myaird.com does. That layout sent
  `/admin*` to the old admin service, so it never served the new Admin.
  `start.sh` no longer starts Caddy on :8080: it refuses `--no-caddy` and
  `--with-caddy` and ignores `AIRD_WITH_CADDY`, and takes its port from
  `--port` or `AIRD_PORT` (default 8001), not `AIRD_FEATURES_PORT`. `stop.sh`
  no longer stops Caddy or anything on 8000, 8080 or the two ports after its
  own (it used to kill any process with "caddy" and "Caddyfile" in its
  arguments, including other Caddies on the host).
- **Who is affected:** self-hosters who started Aird as split services or used
  `start.sh`'s Caddy gateway.
- **Data:** none.
- **To port by hand:** start Aird with `python -m aird` behind any proxy. A
  Caddy an older `start.sh` started keeps running after the upgrade: stop it
  once with `kill "$(cat .aird/run/caddy.pid)"` from the checkout.

### Only the web app's build remains
- **What changes:** the old bundles and their builds are gone: `npm run
  js:build`, `js:share`, `js:core`, `js:browse`, `js:pages`, `css:build` and
  the vendor scripts, with `aird-core.js`, `core/shim.js`, `share/app.js` and
  `css/app.css`. `npm run web:build` (run by `scripts/build_frontend.py` on
  every wheel build) is the only front-end build. `/api/static-manifest`
  returns `{build, files, fonts}` without the old warm and worker lists.
- **Who is affected:** self-hosters and developers who ran the old builds;
  deploy scripts that copied the three old bundles.
- **Data:** none.
- **To port by hand:** delete stale copies of the three untracked bundles from
  old checkouts (production's are removed by the deploy).

### The service worker forgets the old UI's pages
- **What changes:** the page cache is renamed (`aird-pages-v1` →
  `aird-pages-v2`), so the first load after the update drops every cached page:
  the old UI's pages and the cached app page. The worker also trims stale
  static copies (old versions and the deleted old scripts) on each manifest
  load, and no longer skips `/webmail`. A tab still open on an old page from
  before the deploy stops working as its scripts answer 404; reloading opens
  the new app.
- **Who is affected:** everyone. Online, nobody notices; offline, the app opens
  only after one online load since the update ("Aird is offline" until then).
- **Data:** pages only, no user data. Unsent edits from the old Lists page
  still carry over through the kept `collab/blocks/migrate.js`.
- **To port by hand:** nothing.

### The welcome letter links Mail in Aird
- **What changes:** the "Your MyAird account is ready" email said "Webmail:
  https://mail.<domain>/", Stalwart's host, which is no longer a webmail. It
  now says "Mail: <Aird address>/mail" in both its text and HTML parts.
- **Who is affected:** full-account invitees from this release on.
- **Data:** letters already sent keep the old link.
- **To port by hand:** nothing.

### Mail and Chat features the earlier rebuild dropped
- **What changes:** Mail and Chat were rebuilt before this ledger existed;
  their checklists (`web/features/mail.yml`, `web/features/chat.yml`) record
  what was dropped. Switching everyone makes these real:
  - Mail, from Bulwark: proofreading (the browser's spellcheck is on
    instead), searching mail offline, the raw Sieve editor (the rules,
    away reply and sender lists are edited in Mail's settings; read-only
    views of the script remain), shared tag names and colours in group
    mailboxes, a delegates page, and team mailboxes (assignees, done and
    reopen, notes).
  - Chat, from the old page: voting in a poll, ticking list items and
    meeting actions open the item's own page instead of a dialog inside the
    chat; the quick poll and quick list buttons are gone (make one in Polls
    or Lists, then Send to chat); one side panel replaces up to three chat
    windows; there is no live formatting preview while typing (the same
    marks still format the message); each message keeps its own bubble.
- **Who is affected:** everyone who used webmail or the old Chat page.
- **Data:** nothing stored is lost; Bulwark's filters keep running until
  each person brings them over (see above).
- **To port by hand:** nothing; each item's checklist note says what a
  later build would need.

### Chat's composer is a rich-text editor: no Markdown marks; lists and tables
- **What changes:** the Chat composer formats like Word (Ctrl/Cmd+B, I, U,
  Shift+X, the "Aa" format bar) instead of `**bold**`, `*italic*`, `` `code` ``
  and `[label](url)` marks; typing those characters now leaves them as text.
  Messages can carry underline, strikethrough, bulleted and numbered lists,
  and tables (pasted from Excel, Word or Google Sheets, or inserted). The wire
  stays the chat HTML subset (plain text when nothing is formatted); the
  server sanitizer now also keeps `u`, `s`, `ul`, `ol`, `li`, `table`,
  `thead`, `tbody`, `tr`, `th`, `td` and turns `b`, `i`, `del`, `strike` into
  `strong`, `em`, `s`. Previews and notifications read list items as "• …"
  and table cells between " | ". Editing a message changes its formatting
  only when it differs (a formatting-only change is now an edit).
- **Who is affected:** everyone who writes in Chat or Secure Chat; the
  Android app, which shows these bodies through `Html.fromHtml(...)`: tables
  show as their cells' text run together and lists as plain lines (no table
  layout), and the Android composer cannot write underline, lists or tables.
  People who typed Markdown marks out of habit now see the asterisks sent.
- **Data:** stored messages are unchanged and still render. Drafts were kept
  only in memory, so none needed converting.
- **To port by hand:** nothing; an Android update would render `table` and
  `u`/`s` itself (client follow-up).
