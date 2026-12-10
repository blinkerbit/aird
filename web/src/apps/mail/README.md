# Mail section: where it stands (2026-12-10)

Building paused at the user's request until they have reviewed the live
result. Nothing here is merged into main or deployed after d70b524.

## Commits on next/mail

- `1953477` (live fix, two files): the reader asked for
  `header:Received:asText:all` and `header:Return-Path:asAddresses`. Stalwart
  rejects the whole Email/get over either one, so in the live Mail (main
  277c0da) an opened message most likely shows no body or attachments. It can
  be applied onto main as it is, with the user's OK.
- The commit after it: the five section agents' work, plus the coordinator's
  fixes and tests. `web/features/mail.yml` has 133 items done, 11 dropped and
  2 doing.

## Tests

- Unit tests, type checks, lint and ownership: `AIRD_OWNER=mail npm run web:check`
  (result in the commit message).
- Staging e2e (`e2e/mail`, desktop project), last round:
  - **Passes:** ana sends ben mail with attachments, and ben previews them.
  - **Fails:** the rules flow: `ana.reload()` got Aird's 404 page. That was
    a staging artifact, not a code bug:
    - the kit's Aird had last started at 05:41, before this branch got the
      server's fix for reloads through the service worker (f0f4d26, merged
      in e380058 at 07:56);
    - `up.sh` keeps an Aird that is already running, even after the
      checkout's Python changes.
  - **Not reached:** the other six tests (serial mode): undo send and send
    later, notification link, cached inbox within 300 ms, conversation,
    delete-opens-next, phone.
  - The Rules page was checked on its own: it loads, with no error, and
    "New rule" is enabled. Making a rule through it was not checked.
- No e2e yet:
  - folding a long middle of a conversation into "N more" (`mail.2.conversation-view`);
  - the "below the list" and "in place of the list" panes (`mail.2.panes`).

## Waiting on foundation

- **Stalwart's own methods (x:):** the engine refused them, because
  `urn:stalwart:jmap` is listed only per account. That is fixed on aird-next
  in 3231cd6. After merging it, delete `data/stalwart.ts` (route the calls
  back to `getEngine().jmap`) and `data/stalwart.testing.ts` (FakeJmap now has
  the real session shape).
- **After merge window 3:**
  - `data/header-forms.test.ts` should import `headerFormProblem` from
    `@engine/testing`, keeping its scan;
  - the `aird-web/boundaries` disables before `@engine/testing` imports in
    tests can go.

## Waiting on the mail server (Stalwart)

- **Email/query header filters match nothing:** `header:[name]` (does the
  header exist) matches nothing, and `[name, value]` works only for indexed
  headers (Subject, From). So the Newsletters (List-Id, List-Unsubscribe) and
  Invitations (Content-Class) inbox sections stay empty. Needed: keywords set
  on delivery (`$list`, `$canunsubscribe`, an invitation keyword), or header
  filters that work.
- **Staging checks the agents could not make:**
  - redirect `forbiddenFrom`, the `+tag` envelope and Blob/copy;
  - RET/NOTIFY/REQUIRETLS;
  - `undoStatus` canceled and the `sentAt` offset;
  - send on behalf of;
  - searching attachment text, and stemming.

## Needs other sections or services have to meet

- **Mail gateway:** MDN/send, MDN/parse and the `jmap:mdn` capability; a
  translate proxy (LibreTranslate); BIMI result and logo fetch; a
  report-phishing endpoint; spam training; a zip endpoint for several
  messages; IMAP import.
- **Server:**
  - `$wassnoozed` in timers.py;
  - a timer for `x:MailRule`;
  - a probe of `x:MailRule` conditions;
  - an Identity/set guard;
  - principal lookup and delegation;
  - storage for group tags and the team mailbox.
- **Shell:** flush the outbox on sign-out; a manifest `share_target`.
- **Kit:**
  - Tree drag and drop;
  - QueryInput recent searches;
  - TagRef hex colours;
  - dialog `useLayoutEffect` release.
- **Engine:** offline search; a shared tag store; FakeJmap Email/parse and
  Email/import.
- **Other sections and policy:**
  - Tasks, Chat and Contacts APIs (and Contacts groups);
  - Office/TNEF previews;
  - Files share limits and large uploads;
  - org-wide templates and footer.

## Security review (read-only, 2026-12-10)

Nothing lets a message run script in Aird's origin. To fix:

**Medium**

1. **Look-alike links take over the tab.** `reader/MessageBody.tsx`
   `url.startsWith(location.origin)` lets `https://aird.example.com.evil.net`
   and `https://aird.example.com@evil.net` through to `navigate()`. Compare
   `new URL(url).origin` instead, and reject userinfo. The same check is in
   main.
2. **A regex can freeze the tab.** `reader/sanitize.ts` `TRACKER_LABELS`
   backtracks quadratically on long hosts such as `pixel.pixel.…x1`: 9 s at
   240 KB in V8, and it runs even with images blocked. Skip hosts over 253
   characters, and test the labels from `host.split('.')`. The same regex is
   in main.
3. **A fake invite can change real events.** In `reader/invite.tsx` and
   `reader/calendar.ts`, anyone who knows an event's UID can remove it with
   CANCEL, move it with a higher SEQUENCE, or overwrite it through "Add to
   calendar". Require the stored organizer, the invite's ORGANIZER and the
   verified From to match. "Add" should never overwrite, and changes need undo.
4. **A forged Authentication-Results header shows "Verified".**
   `reader/headers.ts` trusts the first header and drops its authserv-id. The
   same happens in `aird/next/mail/links.py` `dkim_covers`. Imported .eml and
   mbox files can carry such a header. Accept only Stalwart's authserv-id.

**Lower**

- **"Edit as new" loads the original's images in the page.** It seeds TipTap
  from raw HTML (`compose/prepare.ts`). Seed it from the cleaned HTML.
- **Quoted HTML goes out raw.** An attacker's `</blockquote>` can put text
  outside the quote. Sanitize before quoting.
- **Some links skip the link check.** `area[href]` and middle-clicks bypass it
  (`reader/frame.tsx`).
- **Unbounded work on the main thread:** `quoteStart` is O(n²), and
  `buildDocument` re-runs on every hover.
- **A mailto unsubscribe sends a subject and body the user can't see.**
- **Smaller items:**
  - image trust keyed on the unverified From;
  - an attached .eml ignores the outer message's junk state;
  - the link check fetches before the user confirms;
  - U+202E is kept in attachment names;
  - endless every-second repeat rules are accepted;
  - the PDF canvas has no size cap;
  - zip import has no limit on unpacked size.

## Next, when the user resumes Mail

1. Merge aird-next (at 3231cd6 or later), drop the x: workaround, and rerun
   `web:check`.
2. Restart the kit with `scripts/staging/down.sh`, then `up.sh`. A plain
   `up.sh` keeps an older running Aird; the last start time is the newest
   "Logging initialized" line in its `run/aird.log`. Then run `e2e/mail` on
   desktop and phone, and fix what fails.
3. Add the two missing e2e tests above, then fix the security findings,
   medium first.
