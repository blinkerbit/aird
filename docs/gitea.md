# Gitea (nginx + Authentik)

Git is served at **https://dx6si.aiccloud.online/gitea/** behind Authentik (group **`gitea`**) → **nginx** (`127.0.0.1:13280`) → **Gitea** (`127.0.0.1:13200`).

## Host layout

| Path | Purpose |
|------|---------|
| `/opt/gitea/docker-compose.yml` | Copy from `deploy/gitea/docker-compose.yml` |
| `/var/lib/gitea/data` | Repos, LFS (`gitea:gitea`) |
| `/var/lib/gitea/config` | `app.ini` |
| `/etc/nginx/sites-available/gitea` | From `deploy/gitea/nginx-gitea.conf` |

Linux group **`gitea`** owns data; add developers with `sudo usermod -aG gitea <user>` if they need shell access to files.

## Install / upgrade

```bash
sudo groupadd --system gitea 2>/dev/null || true
sudo useradd --system -g gitea -d /var/lib/gitea -s /usr/sbin/nologin gitea 2>/dev/null || true
sudo mkdir -p /var/lib/gitea/{data,config} /opt/gitea
sudo chown -R gitea:gitea /var/lib/gitea

sudo apt install -y nginx
sudo cp /home/vis/aird/deploy/gitea/nginx-gitea.conf /etc/nginx/sites-available/gitea
sudo rm -f /etc/nginx/sites-enabled/default
sudo ln -sf /etc/nginx/sites-available/gitea /etc/nginx/sites-enabled/gitea
sudo nginx -t && sudo systemctl enable --now nginx

export GITEA_UID=$(id -u gitea) GITEA_GID=$(id -g gitea)
sudo cp /home/vis/aird/deploy/gitea/docker-compose.yml /opt/gitea/
cd /opt/gitea && sudo docker compose up -d
```

Reload edge Caddy after updating `/opt/edge/caddy/Caddyfile` (add `/gitea/` route), then `docker restart edge-caddy-1`.

## Authentik

The **embedded outpost must only include the root Aird proxy** (not VS Code/Grafana/Gitea providers). Extra providers make Authentik use `/code/outpost.goauthentik.io/callback`, which is not registered → **Redirect URI Error** on `/gitea/` and other paths. Caddy still requires the **`gitea`** group on `/gitea/*`.

1. **Directory → Groups** → **`gitea`** (name must match Caddy).
2. Assign **`gitea`** to users (e.g. `vis`).
3. After group changes, sign out and back in once so `X-Authentik-Groups` includes `gitea`.
4. First visit: complete Gitea’s install wizard (admin user, etc.).

## Git over SSH (optional)

Container maps **`127.0.0.1:13222`** → Gitea SSH. To expose publicly, forward **TCP 13222** (or another port) on your edge host and set `GITEA__server__SSH_PORT` accordingly.

## Push this repo to Gitea

After creating an empty repo in Gitea:

```bash
cd /home/vis/aird
git remote add gitea https://dx6si.aiccloud.online/gitea/<owner>/aird.git
git push gitea main
```
