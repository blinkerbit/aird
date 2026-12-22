# Deploy pieces

Aird runs on its own: `python -m aird --root <dir> -mu` (see the [README](../README.md)), or in a container from the [Containerfile](../Containerfile). Everything in this folder is optional. Each piece is an example, with example names and addresses: copy what you need and change them. A server's own copies (`livekit.yaml`, `docker-compose.yml`, `secrets.env`) are ignored by git.

| Folder or file | What | Needed for |
|---|---|---|
| [livekit/](livekit) | LiveKit server: Compose, `livekit.example.yaml`, `secrets.env.example` | Calls and Meet. Aird reads `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` ([docs/calls.md](../docs/calls.md)). |
| [stalwart/](stalwart) | Stalwart mail server: Compose example, settings example, steps | Mail, Calendar and Contacts ([stalwart/README.md](stalwart/README.md)). Aird reads `AIRD_STALWART_URL`, `AIRD_STALWART_TOKEN` and `AIRD_MAIL_*`, also from `<root>/mail.env`. |
| [authentik/two_step.py](authentik/two_step.py) | Two-step sign-in and safer password resets in Authentik | Single sign-on through Authentik `forward_auth` |
| [edge-caddy-aird-websockets.caddy](edge-caddy-aird-websockets.caddy), [patch-edge-caddy-ws.py](patch-edge-caddy-ws.py), [patch-edge-caddy-assetlinks.py](patch-edge-caddy-assetlinks.py) | Caddy snippets for a front proxy that runs Authentik `forward_auth`: WebSockets go straight to Aird, and Android's asset links are served | Authentik in front of Aird |
| [aird-webauthn.service.conf](aird-webauthn.service.conf) | A systemd drop-in for passkeys | Passkeys |
| [gitea/](gitea) | Gitea behind nginx and Authentik ([docs/gitea.md](../docs/gitea.md)) | Only if you want Gitea |

Never commit a `secrets.env` or `mail.env`. The staging kit ([scripts/staging](../scripts/staging/README.md)) puts the same pieces together on one machine, with a fake Authentik and seeded data, and nothing in it reaches the outside.
