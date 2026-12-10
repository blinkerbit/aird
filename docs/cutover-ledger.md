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
  the new pages.
- **Who is affected:** people who chose the old look for a section; admins
  who set section policies.
- **Data:** the choices (`next_ui_user`) are cleared at the switch. Both
  tables (`next_ui_user`, `next_ui_section`) are dropped one release after the
  old UI is deleted.
- **To port by hand:** nothing.

### Bulwark webmail is retired
- **What changes:** `/webmail` redirects to `/mail` on myaird.com and
  dx6si.aiccloud.online, and Bulwark stops. Mail, folders, sender identities,
  contacts and calendars live in Stalwart and don't move. What Bulwark kept
  itself (its data volume, and settings in each browser) is listed when it is
  retired; anything Aird should keep is imported then, and this entry names
  the rest. Mail filters: where a mailbox's active Sieve script is Bulwark's,
  its filters become Aird rules and Aird's script is turned on, once, so
  filtering doesn't stay on rules nobody can see. A filter Aird's rules can't
  express is listed here at that step.
- **Who is affected:** everyone who used webmail.
- **Data:** see above; updated with what was found when Bulwark is retired.
  Its volume is kept for a week after it stops.
- **To port by hand:** whatever this entry lists after the retirement.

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
- **Data:** nothing stored is lost; Sieve scripts move with Bulwark's
  retirement (see above).
- **To port by hand:** nothing; each item's checklist note says what a
  later build would need.
