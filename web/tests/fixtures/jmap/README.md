# JMAP fixtures

Real HTTP exchanges with the Aird mail gateway (`/api/mail/jmap`, upload,
download), recorded as the seeded person **ana** against the staging kit. The data
is all fake. Use them to test the web app's JMAP client without a server.

`index.json` says how they were recorded: `recordedVia` (`gateway`, or `stalwart`
for a checkout without the gateway), the checkout commit, and the placeholders in
use. Re-record with:

```bash
AIRD_STAGING_FLAGS=mail_gateway=1 scripts/staging/up.sh <checkout-with-the-gateway>
scripts/staging/kit.sh record-jmap-fixtures <that checkout>
```

The output goes to this folder of the kit's own checkout (`--out` to change it).
A re-recording of the same seed differs only in `recordedAt`.

## Format

Each `<name>.json` file holds one exchange:

```json
{
  "name": "changes",
  "description": "…",
  "request":  { "method": "POST", "path": "/api/mail/jmap", "headers": {…}, "body": {…} },
  "response": { "status": 200, "headers": {…}, "body": {…} }
}
```

- **Request body.** `bodyText` takes the place of `body` for an upload.
- **Response body.** A download keeps its bytes inline in `bodyBase64`, with their `sha256`. They are not in a file beside the JSON, because the repo's `.gitignore` drops `*.pdf` and `*.bin`.
- **Headers.** Only these response headers are kept: `content-type`, `content-disposition`, `content-length` (downloads), `retry-after`, `cache-control` and `x-content-type-options`.
- **XSRF token.** `x-xsrftoken: <the _xsrf cookie>` marks where the token goes; its value is never stored.

## Placeholders

The ids are stable, readable stand-ins for Stalwart's. They use JMAP's id alphabet and are taken from the seed.

| Placeholder | Stands for |
| --- | --- |
| `A-ana`, `A-team` | Accounts. `A-team` is the shared mailbox. `A-unknown` exists only in `method-error`. |
| `M-inbox`, `M-sent`, `M-drafts`, `M-junk`, `M-trash`, … | Mailboxes, named by role (or by name). |
| `E-<seed key>` | Emails, keyed from the seed's Message-ID. Examples: `E-q3-plan-1`, `E-harbour-weekly-2-ana`. |
| `T-<first email>` | Threads, named after their first email. |
| `B-<email>`, `B-<email>-<file>`, `B-<email>-part<n>` | A whole message's blob, its attachments' blobs, and its body parts' blobs. `B-upload-notes` is the uploaded blob. |
| `I-ana`, `I-team` | Identities. |
| `st-1`, `st-2`, … | States, numbered in the order they first appear. `st-never-issued` and `st-malformed` are the bad states sent on purpose. |

Addresses use `staging.test`, whatever slot recorded them. Dates follow the seed's
first run, so tests should not depend on them.

## The exchanges

| File | What it shows |
| --- | --- |
| `session.json` | The session the browser gets. It uses gateway URLs, has no `eventSourceUrl`, and lists only allowed capabilities plus `urn:aird:gateway` limits. Accounts: ana and the team mailbox. |
| `mailbox-get.json` | All of ana's mailboxes, with counts and rights. |
| `email-query-get-thread.json` | The inbox list: `Email/query` (collapsed threads), `Email/get` and `Thread/get`, joined by back-references. |
| `email-get-detail.json` | Full bodies of four emails: a PDF attachment, a Word attachment, a newsletter (List-Id, List-Unsubscribe, One-Click) and a calendar invite. |
| `email-set.json` | Marks one email read, with `ifInState`. |
| `changes.json` | `Mailbox/changes`, `Email/changes` and `Thread/changes` since the state before `email-set`. |
| `changes-cannot-calculate.json` | `cannotCalculateChanges` for a state the server never issued. The client should start again with `*/get`. |
| `method-error.json` | Four method errors inside one 200 response: `unsupportedSort`, `unsupportedFilter`, `invalidArguments` and `accountNotFound`. |
| `upload.json` | `POST /api/mail/upload/A-ana/` and its blob. |
| `download.json` | An attachment download. The gateway always sends `application/octet-stream` with `Content-Disposition: attachment`. |
| `gateway-forbidden-method.json` | 403 `urn:aird:gateway:forbiddenMethod`, for a method not on the allowlist. |
| `gateway-xsrf-stale.json` | 403 `{"error": "xsrf_stale"}` for a write without `X-XSRFToken`. |
| `concurrency-limit.json` | Stalwart's own limit, passed through: HTTP 400 `urn:ietf:params:jmap:error:limit` (`maxConcurrentRequests`), with no `Retry-After`. |
| `rate-limited.json` | The gateway's 429 `urn:aird:gateway:rateLimited` with `Retry-After`. |

Never edit these files by hand; record them again.
