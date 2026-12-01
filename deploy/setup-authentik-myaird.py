#!/usr/bin/env python3
"""Create Authentik Forward-auth (single app) for https://myaird.com.

Loads AUTHENTIK_BOOTSTRAP_TOKEN and optional AUTHENTIK_HOST from /opt/edge/.env
or the environment. Attaches only aird + aird-myaird to the embedded outpost
(never vscode/grafana/gitea).
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ENV_FILE = Path("/opt/edge/.env")
PROVIDER_NAME = "aird-myaird"
APP_NAME = "Aird myaird"
APP_SLUG = "aird-myaird"
EXTERNAL_HOST = "https://myaird.com"
GROUP_NAMES = ("aird", "grafana", "vscode")
KEEP_PROVIDER_NAMES = {"aird", PROVIDER_NAME}


def load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        val = val.strip().strip("'").strip('"')
        os.environ.setdefault(key, val)


def api(method: str, base: str, token: str, path: str, body: dict | None = None):
    data = None
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
            if not raw:
                return {}
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise SystemExit(f"{method} {path} -> {exc.code}: {detail}") from exc


def list_all(base: str, token: str, path: str, key: str = "results"):
    """Fetch all pages. Authentik returns pagination.next as a full URL or null."""
    out = []
    url = path
    seen = set()
    while url and url not in seen:
        seen.add(url)
        page = api("GET", base, token, url)
        out.extend(page.get(key) or [])
        nxt = (page.get("pagination") or {}).get("next")
        if not nxt:
            break
        if nxt.startswith(base):
            url = nxt[len(base) :]
        elif nxt.startswith("http"):
            parsed = urllib.parse.urlparse(nxt)
            url = parsed.path + ("?" + parsed.query if parsed.query else "")
        else:
            url = nxt
    return out


def main() -> int:
    load_dotenv(ENV_FILE)
    token = os.environ.get("AUTHENTIK_BOOTSTRAP_TOKEN") or os.environ.get("AK_TOKEN")
    if not token:
        print("AUTHENTIK_BOOTSTRAP_TOKEN missing (/opt/edge/.env or env)", file=sys.stderr)
        return 1
    host = (os.environ.get("AUTHENTIK_HOST") or "https://dx6si.aiccloud.online").rstrip("/")
    # Prefer loopback when on the edge host
    base = "http://127.0.0.1:19000"
    try:
        api("GET", base, token, "/api/v3/core/applications/?page_size=1")
    except SystemExit:
        base = host

    providers = list_all(base, token, "/api/v3/providers/proxy/?page_size=50")
    by_name = {p["name"]: p for p in providers}
    if PROVIDER_NAME in by_name:
        provider_pk = by_name[PROVIDER_NAME]["pk"]
        print(f"provider {PROVIDER_NAME!r} exists id={provider_pk}")
        # Ensure external host is correct
        cur = by_name[PROVIDER_NAME]
        if cur.get("external_host") != EXTERNAL_HOST or cur.get("mode") != "forward_single":
            api(
                "PATCH",
                base,
                token,
                f"/api/v3/providers/proxy/{provider_pk}/",
                {
                    "name": PROVIDER_NAME,
                    "authorization_flow": cur.get("authorization_flow"),
                    "invalidation_flow": cur.get("invalidation_flow"),
                    "external_host": EXTERNAL_HOST,
                    "mode": "forward_single",
                    "internal_host": "",
                },
            )
            print(f"updated external_host -> {EXTERNAL_HOST}")
    else:
        aird = by_name.get("aird")
        if not aird:
            raise SystemExit("provider 'aird' not found; refuse to invent flows")
        body = {
            "name": PROVIDER_NAME,
            "authorization_flow": aird["authorization_flow"],
            "invalidation_flow": aird.get("invalidation_flow"),
            "external_host": EXTERNAL_HOST,
            "mode": "forward_single",
            "internal_host": "",
        }
        # Drop null invalidation_flow if absent
        if not body["invalidation_flow"]:
            body.pop("invalidation_flow")
        created = api("POST", base, token, "/api/v3/providers/proxy/", body)
        provider_pk = created["pk"]
        print(f"created provider {PROVIDER_NAME!r} id={provider_pk}")

    apps = list_all(base, token, "/api/v3/core/applications/?page_size=50")
    apps_by_slug = {a["slug"]: a for a in apps}
    if APP_SLUG in apps_by_slug:
        app = apps_by_slug[APP_SLUG]
        app_pk = app["pk"]
        if app.get("provider") != provider_pk:
            api(
                "PATCH",
                base,
                token,
                f"/api/v3/core/applications/{app_pk}/",
                {"name": APP_NAME, "slug": APP_SLUG, "provider": provider_pk},
            )
        print(f"application {APP_SLUG!r} exists pk={app_pk}")
    else:
        created = api(
            "POST",
            base,
            token,
            "/api/v3/core/applications/",
            {"name": APP_NAME, "slug": APP_SLUG, "provider": provider_pk},
        )
        app_pk = created["pk"]
        print(f"created application {APP_SLUG!r} pk={app_pk}")

    # Group bindings like aird
    groups = list_all(base, token, "/api/v3/core/groups/?page_size=50")
    groups_by_name = {g["name"]: g for g in groups}
    existing = list_all(
        base, token, f"/api/v3/policies/bindings/?target={app_pk}&page_size=50"
    )
    bound_groups = set()
    for b in existing:
        g = b.get("group_obj") or {}
        if g.get("name"):
            bound_groups.add(g["name"])
        elif b.get("group"):
            # resolve
            for name, gobj in groups_by_name.items():
                if gobj["pk"] == b["group"]:
                    bound_groups.add(name)

    for name in GROUP_NAMES:
        if name in bound_groups:
            print(f"binding group {name!r} already on {APP_SLUG}")
            continue
        g = groups_by_name.get(name)
        if not g:
            print(f"warning: group {name!r} missing; skip binding", file=sys.stderr)
            continue
        api(
            "POST",
            base,
            token,
            "/api/v3/policies/bindings/",
            {
                "target": app_pk,
                "group": g["pk"],
                "order": 0,
                "enabled": True,
                "negate": False,
            },
        )
        print(f"bound group {name!r} -> {APP_SLUG}")

    # Outpost: aird + aird-myaird only
    outposts = list_all(base, token, "/api/v3/outposts/instances/?page_size=20")
    if not outposts:
        raise SystemExit("no outposts found")
    outpost = next((o for o in outposts if "Embedded" in (o.get("name") or "")), outposts[0])
    providers_refresh = list_all(base, token, "/api/v3/providers/proxy/?page_size=50")
    want_ids = sorted(
        p["pk"] for p in providers_refresh if p.get("name") in KEEP_PROVIDER_NAMES
    )
    if not want_ids:
        raise SystemExit("aird / aird-myaird provider ids missing after create")
    current = list(outpost.get("providers") or [])
    if set(current) != set(want_ids):
        api(
            "PATCH",
            base,
            token,
            f"/api/v3/outposts/instances/{outpost['pk']}/",
            {"providers": want_ids},
        )
        print(f"outpost {outpost['name']!r} providers -> {want_ids}")
    else:
        print(f"outpost {outpost['name']!r} already has providers {want_ids}")

    print("OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
