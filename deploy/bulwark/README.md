# MyAird webmail (Bulwark)

Stalwart JMAP webmail at `/webmail`, OIDC via Authentik. UI branding uses AirD assets under `branding/` (mounted into the container) and the env vars in `docker-compose.yml`.

To refresh logos after changing `aird/static/img/` or favicon:

```bash
python3 build-branding.py
docker compose up -d
```

`build-branding.py` copies `logo-icon.png` (same file as `/static/img/logo-icon.png`) plus favicons/PWA assets.

Authentik still shows the OAuth app name **Bulwark** unless you rename the provider/application in Authentik (cosmetic on the login screen only).

```bash
docker compose --env-file secrets.env up -d
```