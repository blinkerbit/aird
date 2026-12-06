#!/usr/bin/env python3
"""Register the Bulwark OAuth client on Stalwart (required for SSO on Stalwart 1.0+)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BULWARK_SECRETS = Path(__file__).resolve().parents[1] / "bulwark" / "secrets.env"
MAIL_ENV = Path("/opt/aird-home/mail.env")
HOSTS = ("https://myaird.com", "https://dx6si.aiccloud.online")
LANGS = ("en", "de", "fr", "es", "it", "nl", "pt", "pl", "ru", "uk", "ja", "zh")
CLIENT_ID = "bulwark-webmail"


def _load_env() -> None:
    for path in (MAIL_ENV, BULWARK_SECRETS):
        if not path.is_file():
            continue
        for line in path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            import os

            os.environ.setdefault(key.strip(), value.strip())


def _redirect_uris() -> dict:
    urls: dict[str, bool] = {}
    for host in HOSTS:
        for lang in LANGS:
            urls[f"{host}/webmail/{lang}/auth/callback"] = True
        urls[f"{host}/webmail/api/auth/callback"] = True
    return urls


def _logout_uris() -> dict:
    return {f"{host}/webmail/en/login": True for host in HOSTS}


def main() -> None:
    _load_env()
    sys.path.insert(0, str(ROOT))
    from aird.mail.stalwart import StalwartError, client_from_env

    client = client_from_env()
    if client is None:
        sys.exit("Set AIRD_STALWART_URL and AIRD_STALWART_TOKEN")

    existing_id = None
    for row in client.call("x:OAuthClient/get", {"ids": client.call("x:OAuthClient/query", {}).get("ids") or []}).get(
        "list"
    ) or []:
        if str(row.get("clientId") or "") == CLIENT_ID:
            existing_id = str(row.get("id") or "")
            break

    patch = {
        "redirectUris": _redirect_uris(),
        "postLogoutRedirectUris": _logout_uris(),
        "grantTypes": {"authorizationCode": True, "refreshToken": True},
        "scopes": {"mail": True, "contacts": True, "calendars": True, "files": True, "full": True},
    }

    try:
        if existing_id:
            result = client.call("x:OAuthClient/set", {"update": {existing_id: patch}})
            print("updated", existing_id, json.dumps(result, indent=2)[:300])
        else:
            create = {"clientId": CLIENT_ID, **patch}
            result = client.call("x:OAuthClient/set", {"create": {"bulwark": create}})
            print("created", json.dumps(result, indent=2)[:300])
    except StalwartError as exc:
        sys.exit(str(exc))


if __name__ == "__main__":
    main()