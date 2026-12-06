# Stalwart for myaird.com

One Community-edition node. The server name, and the reverse DNS, is `mail.pothukuchi.com` (`151.245.191.118`).

Mailboxes:

- `username@myaird.com` for Aird users. Authentik user `vis` is the administrator `vis@myaird.com`.
- `pothukuchi.com` for a few people. `vis@pothukuchi.com` is an administrator mailbox. Its client password is `AIRD_MAIL_VIS_POTHUKUCHI_APP_PASSWORD` in `secrets.env`. Authentik sign-in opens `vis@myaird.com`, because the directory maps that login to `myaird.com`.

Webmail is Bulwark at `https://myaird.com/webmail` and `https://dx6si.aiccloud.online/webmail`. Stalwart admin is `https://mail.myaird.com/admin`.

## Two paths

Aiccloud’s public URL (`<slug>.aiccloud.online`) is HTTP and HTTPS only. Mail uses the dedicated IPv4. The Aird website uses the public URL.

| Traffic | Where it goes |
|---|---|
| Aird site, Help, password reset, webcal feed | Custom domain CNAME → `<slug>.aiccloud.online` (VPS port 80) |
| SMTP 25/465, IMAP 993, CalDAV on 443 | Dedicated IPv4. Hostname `mail.pothukuchi.com`. PTR = same name. |

Do not add `mail.pothukuchi.com` or `mail.myaird.com` in the VPS Public URL card.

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
| **Stalwart admin** | `https://mail.myaird.com/admin` |
| **User mail (IMAP/SMTP name)** | `mail.myaird.com` |
| **CalDAV / autoconfig** | `https://mail.myaird.com/...` |

Open **`https://mail.myaird.com/admin`** and sign in with Authentik as `vis`. `https://myaird.com/stalwart` redirects there. `https://myaird.com/admin` stays the Aird admin page.

`python deploy/stalwart/bootstrap.py` applies this rule (then `docker compose restart` if paths still redirect). `python deploy/stalwart/export_dns.py` writes `dns-zone.stalwart.txt` for Cloudflare. After it runs, test from the public internet, not a `10/8` LAN address:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://mail.myaird.com/
curl -s -o /dev/null -w '%{http_code}\n' https://mail.myaird.com/.well-known/caldav
```

Expect `302` then `307` or `200`. `https://mail.myaird.com/` redirects to `/admin`.

## DNS

`mail.pothukuchi.com` A `151.245.191.118`. PTR is the same name. The website A record for `myaird.com` stays on the aiccloud address.

`myaird.com` at Cloudflare, grey cloud (not proxied):

| Type | Name | Value |
|---|---|---|
| MX | `@` | `mail.pothukuchi.com` priority 10 |
| A | `mail` | `151.245.191.118` |
| CNAME | `autoconfig` | `mail.pothukuchi.com` |
| CNAME | `autodiscover` | `mail.pothukuchi.com` |
| TXT | `@` | `v=spf1 mx -all` |
| TXT | `_dmarc` | `v=DMARC1; p=reject; rua=mailto:postmaster@myaird.com` |
| TXT | `v1-ed25519-20261201._domainkey` | DKIM from Stalwart |
| TXT | `v1-rsa-20261201._domainkey` | DKIM from Stalwart |

`pothukuchi.com` already has MX, SPF, and DMARC. Add the two DKIM TXT records from `dns-zone.pothukuchi.txt`. The myaird.com token cannot edit that zone.

## Start

Aird listens on port 80. Stalwart takes 25, 465, 993, and 443.

```bash
# Host postfix must release port 25 (Stalwart binds 0.0.0.0:25).
systemctl disable --now postfix

docker compose -f deploy/stalwart/docker-compose.yml up -d
```

Wizard (first time): `ssh -L 8090:127.0.0.1:8090`, then `http://127.0.0.1:8090`.

- Hostname: `mail.pothukuchi.com`
- Domain: `myaird.com`
- Certificate names: `mail.pothukuchi.com` and `mail.myaird.com`

Copy `secrets.env.example` to `secrets.env`. Set `AIRD_STALWART_TOKEN` and `AIRD_MAIL_SECRET`. **`AIRD_STALWART_URL` should be `https://127.0.0.1:443`** so Aird provisions over loopback; the public internet still gets `404` on `/jmap`. Create `noreply@myaird.com` and set `AIRD_MAIL_SMTP_PASSWORD`. Point Aird at the same env file.

```bash
python deploy/stalwart/bootstrap.py
```

10 outgoing messages per mailbox per day (`noreply@` and `admin@` exempt). 2 GB per mailbox. Incoming mail is not counted.

Clients: IMAP `mail.pothukuchi.com` 993 SSL, SMTP 465 SSL, CalDAV `https://mail.myaird.com/.well-known/caldav`. Username is the full address.