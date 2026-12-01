# Stalwart for example.net

One Community-edition node. Mailboxes are `username@example.net`. The name on the way out, and the reverse DNS, is `mail.example.org`.

## Two paths

provider’s public URL (`<slug>.provider.test` and `slug-PORT.provider.test`) is HTTP and HTTPS only. SMTP, IMAP, and POP do not go through it. Mail uses the dedicated IPv4. The Aird website uses the public URL.

| Traffic | Where it goes |
|---|---|
| Aird site, Help, password reset, webcal feed | Custom domain CNAME → `<slug>.provider.test` (VPS port 80) |
| SMTP 25/465/587, IMAP 993, POP 995, CalDAV on 443 | Dedicated IPv4 of this VPS. Hostname `mail.example.org`. Reverse DNS is the same name. |

Do not add `mail.example.org` or `mail.example.net` in the VPS Public URL card. That card wants a CNAME to the slug, and the proxy will not carry mail.

Allowed proxy ports are 80 and 3000, 3001, 4200, 5000, 5001, 5173, 8000, 8001, 8080, 8443, 8888, 9000, 9090. Port 993 is not one of them.

## DNS

`mail.example.org` is an A record to the dedicated IPv4. It is not a CNAME to the slug.

`example.net` at Cloudflare, grey cloud (not proxied):

| Type | Name | Value |
|---|---|---|
| MX | `@` | `mail.example.net` priority 10 |
| CNAME | `mail` | `mail.example.org` |
| CNAME | `autoconfig` | `mail.example.org` |
| CNAME | `autodiscover` | `mail.example.org` |
| TXT | `@` | `v=spf1 a:mail.example.org mx ~all` |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:admin@example.net` |

Add the DKIM CNAMEs Stalwart shows after the domain exists.

The website name (the Aird app) is a separate provider custom domain: TXT `_aic-verify` with the value from the Public URL card, CNAME to `<slug>.provider.test`, then Verify. TLS for that name is the proxy certificate. It does not cover IMAP.

## Start

Aird listens on port 80 so the public URL reaches it. Stalwart takes 25, 465, 587, 993, 995, and 443 on the VPS. 443 here is the dedicated IP, not the provider URL.

```bash
docker compose -f deploy/stalwart/docker-compose.yml up -d
```

Wizard: `ssh -L 8090:127.0.0.1:8090`, then `http://127.0.0.1:8090`.

- Hostname: `mail.example.org`
- Domain: `example.net`
- Certificate names: `mail.example.org` and `mail.example.net`

Copy `secrets.env.example` to `secrets.env`. Set the admin API token and `AIRD_MAIL_SECRET`. Create `noreply@example.net` and set `AIRD_MAIL_SMTP_PASSWORD`.

```bash
python deploy/stalwart/bootstrap.py
```

10 outgoing messages per mailbox per day. `noreply@` and `admin@` are exempt. Each mailbox is 2 GB. Incoming mail is not counted.

Clients use the full address and the Aird password: IMAP `mail.example.net` 993 SSL, SMTP 465 SSL, CalDAV `https://mail.example.net/.well-known/caldav`. Those connections hit the dedicated IP. Thunderbird, Outlook autodiscover, and Gmail IMAP all use that path. Google Calendar and Outlook subscribe to the webcal link on Settings, which is served by Aird through the public URL.
