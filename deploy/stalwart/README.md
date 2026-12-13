# Stalwart for myaird.com

One Community-edition node. The server name, and the reverse DNS, is `mail.pothukuchi.com` (`151.245.191.118`).

Mailboxes:

- `username@myaird.com` for Aird users. Authentik user `vis` is the administrator `vis@myaird.com`.
- `pothukuchi.com` for a few people. `vis@pothukuchi.com` is an administrator mailbox. Its client password is `AIRD_MAIL_VIS_POTHUKUCHI_APP_PASSWORD` in `secrets.env`. Authentik sign-in opens `vis@myaird.com`, because the directory maps that login to `myaird.com`.

Webmail is Bulwark at `https://myaird.com/webmail` and `https://dx6si.aiccloud.online/webmail`. Stalwart admin is `https://mail.myaird.com/admin`.

## Who gets a mailbox

Only Aird creates mailboxes.

- Each Aird user gets one mailbox of their own. Aird records it in the `mailboxes` table and never works it out from the username again: Aird user `test` (Authentik `vis`) owns `vis@myaird.com`.
- Aird writes that address to the Authentik user's `aird_mailbox` attribute. The Bulwark and Stalwart admin apps let in only users who have it (expression policy "Aird mailbox required", engine mode "all"). The "Aird mail profile" mapping signs them in as that mailbox. Without this, Stalwart's OIDC directory makes a mailbox for anyone who signs in, and Community edition cannot turn that off. `setup_authentik_mail.py` sets up both.
- An admin adds extra mailboxes, such as `support@`, at `/admin/mailboxes` in Aird. Each one is a Stalwart group. Members sign in as themselves. They see it in webmail under **Shared**, and in mail apps as `Shared Folders/<address>` with their own app password. They can send as it. A group has no password of its own.
- `aird-mail-sync.timer` is disabled and `sync_authentik_mailboxes.py` is retired. It made a mailbox for every Authentik user in `aird` or `authentik Admins`.
- The OIDC directory's `claimGroups` is off, so Authentik groups do not become mailboxes.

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
- `587` — submission with STARTTLS, or TLS from the first byte (Outlook proxy)
- `443` — TLS for CalDAV and Mozilla/Outlook autoconfig only
- `80` — Caddy. The Outlook proxy's certificate renews through it (HTTP-01).

Not published by Docker: `587`, `995` (POP), `4190` (ManageSieve). Port `8080` is bound to `127.0.0.1:8090` in Docker for admin and for Aird provisioning. Host ports `993`, `465` and `587` belong to the Outlook proxy below.

## Outlook proxy and real client addresses

`outlook_proxy.py` (service `outlook-mail-proxy`) listens on host ports 993, 465 and 587. It hides XOAUTH2, which Outlook cannot complete, and connects to Stalwart at `127.0.0.1:1993` and `127.0.0.1:1465`. Docker delivers those connections from the gateway `172.19.0.1`. So the proxy opens each one with a PROXY protocol v1 line that names the real client, and Stalwart logs and bans that client instead of the gateway.

The proxy reads each client's address before it contacts Stalwart. If it has none, it drops the connection instead of sending `PROXY UNKNOWN`, because Stalwart would log that as the gateway, which it never blocks.

On 587 the proxy already talks TLS to Stalwart, so Stalwart would accept a password sent before STARTTLS. The proxy hides AUTH until the client starts TLS, and answers 530 to anything but EHLO, HELO, NOOP, RSET and QUIT.

Port 587 also takes TLS from the first byte, which New Outlook's recommended settings use (`smtp.myaird.com`, 587, SSL/TLS). The proxy waits up to 0.3 seconds for a TLS hello. If none comes, it greets in cleartext and the STARTTLS rules above apply, so STARTTLS clients get the greeting about 0.3 seconds late.

| Setting | Value |
|---|---|
| Listeners `imaps` (993) and `submissions` (465) | `overrideProxyTrustedNetworks` = `172.19.0.1`. A connection from that address without a PROXY line is dropped. |
| Global `proxyTrustedNetworks`, other listeners | Empty. The global list would apply to every listener, and Aird's JMAP reaches 443 from the same gateway without a PROXY line. |
| Never block (`x:AllowedIp`) | `127.0.0.1` and `172.19.0.1`. The gateway also carries Aird's JMAP calls and Caddy's autodiscover requests to 8090. `172.16.0.0/12` was removed. |
| Stdout tracer | IMAP/SMTP connection starts, failed logins, bans and PROXY errors, in `sudo docker logs stalwart`. |

`python3 deploy/stalwart/proxy_protocol.py` prints these settings and `--apply` restores them. If the `stalwart_default` network gets another gateway, add `--gateway <address>`. Listener changes need `sudo docker restart stalwart`, then `sudo systemctl restart outlook-mail-proxy`. To undo, run `--undo`, put back the previous `outlook_proxy.py` from git, and restart both.

Set up on 2026-12-08. Before that, every proxied client looked like `172.19.0.1`. Stalwart banned it for port scanning on 2026-12-07, which broke Aird's username checks and mailbox lookups for a day. Until 20:40 UTC that day, a client that hung up straight after the TLS handshake still showed as `172.19.0.1`.

## Outlook proxy certificate

The proxy has its own Let's Encrypt certificate in `/etc/letsencrypt/live/mail.myaird.com/`, and loads it only when it starts. Stalwart has a separate certificate for 443 and renews it with its own ACME.

The certificate covers `mail.myaird.com`, `mail.pothukuchi.com`, `imap.myaird.com`, `smtp.myaird.com`, `autodiscover.myaird.com` and `autoconfig.myaird.com`. All six names resolve to `151.245.191.118`. It was first issued on 2026-12-06, and `imap` and `smtp` were added on 2026-12-08.

It renews by itself with HTTP-01. Port 80 on the dedicated IPv4 reaches Caddy on the host.

| Part | What it does |
|---|---|
| `mail-cert-renew.timer` | Runs `mail-cert-renew.service` twice a day at a random time. certbot renews once Let's Encrypt's suggested window (ARI) opens; without ARI it renews at two thirds of the lifetime. For a 90-day certificate, both come to about 30 days before expiry. |
| `/usr/local/sbin/mail-cert-renew` | Runs `certbot renew` from the `certbot/certbot:v5.10.0` image with host networking. If `fullchain.pem` is then newer than the running proxy, it restarts `outlook-mail-proxy`. That also catches a certificate renewed by hand. |
| `/etc/letsencrypt/renewal/mail.myaird.com.conf` | `authenticator = standalone`, `http01_port = 8402`, `http01_address = 127.0.0.1`. certbot answers challenges on loopback, and only while it runs. |
| `/opt/edge/caddy/Caddyfile` | Snippet `mail_cert_acme`. On port 80, all six names forward `/.well-known/acme-challenge/*` to `127.0.0.1:8402`. A challenge certbot doesn't answer, or one sent while certbot isn't running, is redirected to `https://mail.myaird.com` as before. Stalwart's own ACME is not affected. |

The script and both units have their sources next to this file: `mail-cert-renew`, `mail-cert-renew.service` and `mail-cert-renew.timer`. Install them with `sudo install`, then run `sudo systemctl daemon-reload`.

```bash
sudo /usr/local/sbin/mail-cert-renew --dry-run   # renews against Let's Encrypt staging; changes nothing
systemctl list-timers mail-cert-renew.timer
sudo journalctl -u mail-cert-renew.service
echo | openssl s_client -connect 127.0.0.1:993 -servername imap.myaird.com 2>/dev/null | openssl x509 -noout -enddate -ext subjectAltName
```

On the server, test against `127.0.0.1`, because traffic from the host to the dedicated IPv4 doesn't come back to it. certbot logs to `/var/log/letsencrypt/letsencrypt.log`.

To change the names, run this command, then `sudo systemctl start mail-cert-renew.service`, which restarts the proxy. Each name needs DNS pointing at `151.245.191.118` and an entry in the Caddy site list.

```bash
sudo docker run --rm --network host \
  -v /etc/letsencrypt:/etc/letsencrypt -v /var/lib/letsencrypt:/var/lib/letsencrypt -v /var/log/letsencrypt:/var/log/letsencrypt \
  certbot/certbot:v5.10.0 certonly --cert-name mail.myaird.com \
  --standalone --http-01-port 8402 --http-01-address 127.0.0.1 --key-type ecdsa \
  -d mail.myaird.com -d mail.pothukuchi.com -d imap.myaird.com -d smtp.myaird.com \
  -d autodiscover.myaird.com -d autoconfig.myaird.com
```

What breaks renewal:

- A name's DNS moving away from `151.245.191.118`, or Cloudflare proxying it (orange cloud). If one name fails, the whole renewal fails, so take a name off the certificate before you move it.
- Port 80 closed on the dedicated IPv4, or the Caddy snippet removed.
- A CAA record that names only Stalwart's ACME account. The one in `dns-zone.stalwart.txt` allows only `acct/4068191031`, but certbot uses `acct/4087272941`. If you publish CAA for `myaird.com`, list both accounts. `pothukuchi.com` allows `letsencrypt.org` for any account.

To update certbot, change `IMAGE` in the script, in both the repo copy and `/usr/local/sbin`.

On 2026-12-06 the first certificate was issued by stopping Caddy for about 20 seconds so that certbot could use port 80. With the Caddy route, that isn't needed.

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
| A | `imap` | `151.245.191.118` (New Outlook's suggested name) |
| A | `smtp` | `151.245.191.118` (New Outlook's suggested name) |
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

Clients: IMAP `mail.pothukuchi.com` 993 SSL, SMTP 465 SSL, CalDAV `https://mail.myaird.com/.well-known/caldav`. Username is the full address. New Outlook's recommended settings also work: IMAP `imap.myaird.com` 993 SSL/TLS, SMTP `smtp.myaird.com` 587 SSL/TLS. So does SMTP 587 with STARTTLS.