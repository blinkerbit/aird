# Stalwart for myaird.com

One Community-edition node. Mailboxes are `username@myaird.com`. The name on the way out, and the reverse DNS, is `mail.pothukuchi.com`.

## Two paths

Aiccloud’s public URL (`<slug>.aiccloud.online` and `slug-PORT.aiccloud.online`) is HTTP and HTTPS only. SMTP, IMAP, and POP do not go through it. Mail uses the dedicated IPv4. The Aird website uses the public URL.

| Traffic | Where it goes |
|---|---|
| Aird site, Help, password reset, webcal feed | Custom domain CNAME → `<slug>.aiccloud.online` (VPS port 80) |
| SMTP 25/465/587, IMAP 993, POP 995, CalDAV on 443 | Dedicated IPv4 of this VPS. Hostname `mail.pothukuchi.com`. Reverse DNS is the same name. |

Do not add `mail.pothukuchi.com` or `mail.myaird.com` in the VPS Public URL card. That card wants a CNAME to the slug, and the proxy will not carry mail.

Allowed proxy ports are 80 and 3000, 3001, 4200, 5000, 5001, 5173, 8000, 8001, 8080, 8443, 8888, 9000, 9090. Port 993 is not one of them.

## DNS

`mail.pothukuchi.com` is an A record to the dedicated IPv4. It is not a CNAME to the slug.

`myaird.com` at Cloudflare, grey cloud (not proxied):

| Type | Name | Value |
|---|---|---|
| MX | `@` | `mail.myaird.com` priority 10 |
| CNAME | `mail` | `mail.pothukuchi.com` |
| CNAME | `autoconfig` | `mail.pothukuchi.com` |
| CNAME | `autodiscover` | `mail.pothukuchi.com` |
| TXT | `@` | `v=spf1 a:mail.pothukuchi.com mx ~all` |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:admin@myaird.com` |

Add the DKIM CNAMEs Stalwart shows after the domain exists.

The website name (the Aird app) is a separate aiccloud custom domain: TXT `_aic-verify` with the value from the Public URL card, CNAME to `<slug>.aiccloud.online`, then Verify. TLS for that name is the proxy certificate. It does not cover IMAP.

## Start

Aird listens on port 80 so the public URL reaches it. Stalwart takes 25, 465, 587, 993, 995, and 443 on the VPS. 443 here is the dedicated IP, not the aiccloud URL.

```bash
docker compose -f deploy/stalwart/docker-compose.yml up -d
```

Wizard: `ssh -L 8090:127.0.0.1:8090`, then `http://127.0.0.1:8090`.

- Hostname: `mail.pothukuchi.com`
- Domain: `myaird.com`
- Certificate names: `mail.pothukuchi.com` and `mail.myaird.com`

Copy `secrets.env.example` to `secrets.env`. Set the admin API token and `AIRD_MAIL_SECRET`. Create `noreply@myaird.com` and set `AIRD_MAIL_SMTP_PASSWORD`.

```bash
python deploy/stalwart/bootstrap.py
```

10 outgoing messages per mailbox per day. `noreply@` and `admin@` are exempt. Each mailbox is 2 GB. Incoming mail is not counted.

Clients use the full address and the Aird password: IMAP `mail.myaird.com` 993 SSL, SMTP 465 SSL, CalDAV `https://mail.myaird.com/.well-known/caldav`. Those connections hit the dedicated IP. Thunderbird, Outlook autodiscover, and Gmail IMAP all use that path. Google Calendar and Outlook subscribe to the webcal link on Settings, which is served by Aird through the public URL.
