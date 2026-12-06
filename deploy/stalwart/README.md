# Stalwart for example.net

One Community-edition node. The server name, and the reverse DNS, is `mail.example.org` (`203.0.113.10`).

Mailboxes:

- `username@example.net` for Aird users. Authentik user `vis` is the administrator `vis@example.net`.
- `example.org` for a few people. `vis@example.org` is an administrator mailbox. Its client password is `AIRD_MAIL_VIS_POTHUKUCHI_APP_PASSWORD` in `secrets.env`. Authentik sign-in opens `vis@example.net`, because the directory maps that login to `example.net`.

Webmail is Bulwark at `https://example.net/webmail` and `https://host-1.provider.test/webmail`. Stalwart admin is `https://mail.example.net/admin`.

## Two paths

provider’s public URL (`<slug>.provider.test`) is HTTP and HTTPS only. Mail uses the dedicated IPv4. The Aird website uses the public URL.

| Traffic | Where it goes |
|---|---|
| Aird site, Help, password reset, webcal feed | Custom domain CNAME → `<slug>.provider.test` (VPS port 80) |
| SMTP 25/465, IMAP 993, CalDAV on 443 | Dedicated IPv4. Hostname `mail.example.org`. PTR = same name. |

Do not add `mail.example.org` or `mail.example.net` in the VPS Public URL card.

## Published ports

On the VPS host firewall, allow **only** on the dedicated IPv4:

- `25` — SMTP (inbound and outbound to the internet)
- `465` — submission (Thunderbird send)
- `993` — IMAP
- `443` — TLS for CalDAV and Mozilla/Outlook autoconfig only

Not published: `587`, `995` (POP), `4190` (ManageSieve). Port `8080` is bound to `127.0.0.1:8090` in Docker for admin and for Aird provisioning.

## HTTP access control

Public HTTPS answers **404** for `/api` (except `/api/discover`), `/metrics`, and `/form`. `/admin`, `/login`, and `/jmap` are open so Authentik sign-in and webmail work.

Still public on `443`:

- `/.well-known/*` (CalDAV discovery, JMAP well-known redirect, autoconfig)
- `/dav/*` (CalDAV for Thunderbird calendar sync)
- `/mail/config-v1.1.xml`, `/autodiscover/*`
- `/robots.txt`

| Use | URL |
|---|---|
| **Stalwart admin** | `https://mail.example.net/admin` |
| **User mail (IMAP/SMTP name)** | `mail.example.net` |
| **CalDAV / autoconfig** | `https://mail.example.net/...` |

Open **`https://mail.example.net/admin`** and sign in with Authentik as `vis`. `https://example.net/stalwart` redirects there. `https://example.net/admin` stays the Aird admin page.

`python deploy/stalwart/bootstrap.py` applies this rule (then `docker compose restart` if paths still redirect). `python deploy/stalwart/export_dns.py` writes `dns-zone.stalwart.txt` for Cloudflare. After it runs, test from the public internet, not a `10/8` LAN address:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://mail.example.net/
curl -s -o /dev/null -w '%{http_code}\n' https://mail.example.net/.well-known/caldav
```

Expect `302` then `307` or `200`. `https://mail.example.net/` redirects to `/admin`.

## DNS

`mail.example.org` A `203.0.113.10`. PTR is the same name. The website A record for `example.net` stays on the provider address.

`example.net` at Cloudflare, grey cloud (not proxied):

| Type | Name | Value |
|---|---|---|
| MX | `@` | `mail.example.org` priority 10 |
| A | `mail` | `203.0.113.10` |
| CNAME | `autoconfig` | `mail.example.org` |
| CNAME | `autodiscover` | `mail.example.org` |
| TXT | `@` | `v=spf1 mx -all` |
| TXT | `_dmarc` | `v=DMARC1; p=reject; rua=mailto:postmaster@example.net` |
| TXT | `v1-ed25519-20261201._domainkey` | DKIM from Stalwart |
| TXT | `v1-rsa-20261201._domainkey` | DKIM from Stalwart |

`example.org` already has MX, SPF, and DMARC. Add the two DKIM TXT records from `dns-zone.pothukuchi.txt`. The example.net token cannot edit that zone.

## Start

Aird listens on port 80. Stalwart takes 25, 465, 993, and 443.

```bash
# Host postfix must release port 25 (Stalwart binds 0.0.0.0:25).
systemctl disable --now postfix

docker compose -f deploy/stalwart/docker-compose.yml up -d
```

Wizard (first time): `ssh -L 8090:127.0.0.1:8090`, then `http://127.0.0.1:8090`.

- Hostname: `mail.example.org`
- Domain: `example.net`
- Certificate names: `mail.example.org` and `mail.example.net`

Copy `secrets.env.example` to `secrets.env`. Set `AIRD_STALWART_TOKEN` and `AIRD_MAIL_SECRET`. **`AIRD_STALWART_URL` should be `https://127.0.0.1:443`** so Aird provisions over loopback; the public internet still gets `404` on `/jmap`. Create `noreply@example.net` and set `AIRD_MAIL_SMTP_PASSWORD`. Point Aird at the same env file.

```bash
python deploy/stalwart/bootstrap.py
```

10 outgoing messages per mailbox per day (`noreply@` and `admin@` exempt). 2 GB per mailbox. Incoming mail is not counted.

Clients: IMAP `mail.example.org` 993 SSL, SMTP 465 SSL, CalDAV `https://mail.example.net/.well-known/caldav`. Username is the full address.