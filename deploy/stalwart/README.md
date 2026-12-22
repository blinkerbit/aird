# Stalwart for Aird

Aird's Mail, Calendar and Contacts sections use a [Stalwart](https://stalw.art) mail server: Aird creates the mailboxes and talks to Stalwart over JMAP. One Community-edition node is enough.

## Start

1. Pick the names: a mail domain (`example.com`) and a mail host (`mail.example.com`) on a public IPv4 whose reverse DNS is that host. SMTP and IMAP don't go through an HTTP proxy, so the host needs these ports open: 25 (SMTP), 465 (submission), 993 (IMAP) and 443 (CalDAV, CardDAV, JMAP).
2. Copy `docker-compose.example.yml` to `docker-compose.yml`, set the alias, and run `docker compose up -d`. If a host postfix holds port 25, stop it first.
3. Open the setup wizard through an SSH tunnel (`ssh -L 8090:127.0.0.1:8090 <server>`, then `http://127.0.0.1:8090`). Add the mail domain, and create an admin API token.
4. Give Aird its settings: copy `secrets.env.example` to `<root>/mail.env` (mode 600) and fill it in. Aird reads it at start, so restart Aird afterwards.
5. Publish DNS for the domain:
   - `MX @ → mail.example.com`, and an `A` record for the mail host;
   - `TXT @ "v=spf1 mx -all"` and a DMARC record;
   - the two DKIM records Stalwart shows under the domain;
   - `autoconfig` and `autodiscover` CNAMEs to the mail host, for mail apps.

## Who gets a mailbox

Only Aird creates mailboxes. Each Aird user gets one of their own, at `<username>@<mail domain>`. Aird records it in its `mailboxes` table. An admin adds shared mailboxes (such as `support@`) at `/admin/mailboxes`. Each one is a Stalwart group, and its members open it with their own sign-in.

If Stalwart signs people in through OIDC (Authentik, say), its directory makes a mailbox for anyone who signs in, and Community edition can't turn that off. So limit Stalwart's OIDC app to people who have an Aird mailbox. Aird writes the address to the Authentik user's `aird_mailbox` attribute, which an expression policy can check. Keep the directory's `claimGroups` off, so groups don't turn into mailboxes.

## Checks

- `curl -s -o /dev/null -w '%{http_code}' https://mail.example.com/.well-known/caldav` gives 307 or 200.
- The Admin → Mail page in Aird shows the server as reachable.
