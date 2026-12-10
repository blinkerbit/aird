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
