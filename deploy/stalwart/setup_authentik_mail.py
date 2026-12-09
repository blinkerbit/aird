"""Create Authentik OAuth clients for Bulwark and the Stalwart admin UI.

Idempotent. Reads AUTHENTIK_BOOTSTRAP_TOKEN from /opt/edge/.env.
Writes client secrets to deploy/bulwark/secrets.env (mode 600).
"""

from __future__ import annotations

import json
import secrets
import urllib.request
from pathlib import Path

EDGE = Path("/opt/edge/.env")
OUT = Path(__file__).resolve().parents[1] / "bulwark" / "secrets.env"
BASE = "http://127.0.0.1:19000"
HOSTS = ("https://example.net", "https://host-1.provider.test")
ISSUER_HOST = "https://host-1.provider.test"
MAIL_HOST = "https://mail.example.net"

# Aird writes each person's own mailbox to the aird_mailbox attribute. Sign-in
# opens that mailbox, so the Authentik username never picks or creates one.
PROFILE_EXPR = """\
attrs = user.attributes if isinstance(user.attributes, dict) else {}
mailbox = str(attrs.get("aird_mailbox") or "").strip().lower()
local = mailbox.split("@")[0] if mailbox else (user.username or "user").split("@")[0]
pic = str(attrs.get("avatar") or "")
return {
    "preferred_username": local,
    "name": user.name,
    "nickname": local,
    "picture": pic,
}
"""

# Stalwart makes a mailbox for anyone who signs in, and Community edition cannot
# turn that off. So the mail apps admit only people Aird gave a mailbox.
GATE_NAME = "Aird mailbox required"
GATE_EXPR = """\
attrs = request.user.attributes if isinstance(request.user.attributes, dict) else {}
if str(attrs.get("aird_mailbox") or "").strip():
    return True
ak_message("Mail is for people with an Aird mailbox. Ask an admin.")
return False
"""


def _token() -> str:
    for line in EDGE.read_text().splitlines():
        if line.startswith("AUTHENTIK_BOOTSTRAP_TOKEN="):
            return line.split("=", 1)[1].strip()
    raise SystemExit("AUTHENTIK_BOOTSTRAP_TOKEN missing")


def api(method: str, path: str, body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        BASE + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {_token()}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read()
    return json.loads(raw) if raw else {}


def _find(path: str, name: str) -> dict | None:
    data = api("GET", path + "?page_size=100")
    for row in data.get("results") or []:
        if row.get("name") == name:
            return row
    return None


def ensure_scope() -> str:
    existing = _find("/api/v3/propertymappings/provider/scope/", "Aird mail profile")
    body = {
        "name": "Aird mail profile",
        "scope_name": "profile",
        "expression": PROFILE_EXPR,
        "description": "Mailbox local-part for Stalwart",
    }
    if existing:
        api("PATCH", f"/api/v3/propertymappings/provider/scope/{existing['pk']}/", body)
        return existing["pk"]
    created = api("POST", "/api/v3/propertymappings/provider/scope/", body)
    return created["pk"]


def _scope_pks(profile_pk: str) -> list[str]:
    data = api("GET", "/api/v3/propertymappings/provider/scope/?page_size=100")
    wanted = {"openid", "email"}
    pks = [profile_pk]
    for row in data.get("results") or []:
        if row.get("scope_name") in wanted and "default" in (row.get("name") or "").lower():
            pks.append(row["pk"])
    return pks


def _full_scope_pk() -> str:
    data = api("GET", "/api/v3/propertymappings/provider/scope/?page_size=100")
    for row in data.get("results") or []:
        if row.get("scope_name") == "urn:stalwart:oauth:scope:full":
            return row["pk"]
    created = api(
        "POST",
        "/api/v3/propertymappings/provider/scope/",
        {
            "name": "Stalwart full access",
            "scope_name": "urn:stalwart:oauth:scope:full",
            "expression": "return {}",
            "description": "Requested by Bulwark. Stalwart grants only what the account may do.",
        },
    )
    return created["pk"]


def _uris_bulwark() -> list[dict]:
    rows = []
    for host in HOSTS:
        rows.append({"matching_mode": "strict", "url": f"{host}/webmail"})
        rows.append({"matching_mode": "strict", "url": host})
        rows.append(
            {
                "matching_mode": "regex",
                "url": host.replace(".", r"\.") + r"/webmail/.*/auth/callback",
            }
        )
    return rows


def _uris_admin() -> list[dict]:
    return [
        {"matching_mode": "strict", "url": f"{MAIL_HOST}/admin/oauth/callback"},
        {"matching_mode": "strict", "url": f"{MAIL_HOST}/admin/login"},
        {"matching_mode": "strict", "url": MAIL_HOST},
    ]


def ensure_provider(name: str, client_type: str, uris: list[dict], scopes: list[str], client_id: str, client_secret: str) -> dict:
    flows = {row["slug"]: row["pk"] for row in api("GET", "/api/v3/flows/instances/?page_size=100").get("results") or []}
    body = {
        "name": name,
        "authorization_flow": flows["default-provider-authorization-implicit-consent"],
        "invalidation_flow": flows["default-provider-invalidation-flow"],
        "client_type": client_type,
        "client_id": client_id,
        "client_secret": client_secret,
        "redirect_uris": {"uris": uris} if False else uris,
        "sub_mode": "user_username",
        "include_claims_in_id_token": True,
        "property_mappings": scopes,
        "signing_key": api("GET", "/api/v3/crypto/certificatekeypairs/?page_size=20")["results"][0]["pk"],
    }
    existing = _find("/api/v3/providers/oauth2/", name)
    if existing:
        body.pop("client_secret", None)
        return api("PATCH", f"/api/v3/providers/oauth2/{existing['pk']}/", body)
    return api("POST", "/api/v3/providers/oauth2/", body)


def ensure_app(name: str, slug: str, provider_pk: int) -> None:
    existing = _find("/api/v3/core/applications/", name)
    body = {
        "name": name,
        "slug": slug,
        "provider": provider_pk,
        "meta_launch_url": f"{HOSTS[0]}/webmail" if slug == "bulwark" else f"{MAIL_HOST}/admin",
        "open_in_new_tab": True,
    }
    if existing:
        api("PATCH", f"/api/v3/core/applications/{existing['pk']}/", body)
        return
    api("POST", "/api/v3/core/applications/", body)


def ensure_mailbox_gate(slugs: tuple[str, ...] = ("bulwark", "stalwart-admin")) -> None:
    """Bind the aird_mailbox policy to the mail apps; every binding must pass."""
    existing = _find("/api/v3/policies/expression/", GATE_NAME)
    body = {"name": GATE_NAME, "expression": GATE_EXPR, "execution_logging": False}
    if existing:
        api("PATCH", f"/api/v3/policies/expression/{existing['pk']}/", body)
        policy_pk = existing["pk"]
    else:
        policy_pk = api("POST", "/api/v3/policies/expression/", body)["pk"]
    for slug in slugs:
        app = api("GET", f"/api/v3/core/applications/{slug}/")
        bindings = api("GET", f"/api/v3/policies/bindings/?target={app['pk']}&page_size=100")
        if not any(row.get("policy") == policy_pk for row in bindings.get("results") or []):
            api(
                "POST",
                "/api/v3/policies/bindings/",
                {"policy": policy_pk, "target": app["pk"], "order": 10, "enabled": True, "timeout": 30},
            )
        api("PATCH", f"/api/v3/core/applications/{slug}/", {"policy_engine_mode": "all"})


def main() -> None:
    profile = ensure_scope()
    scopes = _scope_pks(profile)
    bulwark_id = "bulwark-webmail"
    bulwark_secret = secrets.token_urlsafe(32)
    admin_id = "stalwart-webui"
    admin_secret = secrets.token_urlsafe(24)
    # Keep an existing secret if the provider already exists.
    existing_b = _find("/api/v3/providers/oauth2/", "Bulwark")
    existing_a = _find("/api/v3/providers/oauth2/", "Stalwart admin")
    if existing_b:
        bulwark_id = existing_b.get("client_id") or bulwark_id
    if existing_a:
        admin_id = existing_a.get("client_id") or admin_id
    bulwark = ensure_provider(
        "Bulwark",
        "confidential",
        _uris_bulwark(),
        [*scopes, _full_scope_pk()],
        bulwark_id,
        bulwark_secret,
    )
    admin = ensure_provider("Stalwart admin", "public", _uris_admin(), scopes, admin_id, admin_secret)
    if not existing_b:
        bulwark_secret = bulwark.get("client_secret") or bulwark_secret
    else:
        bulwark_secret = ""
    ensure_app("Bulwark", "bulwark", bulwark["pk"])
    ensure_app("Stalwart admin", "stalwart-admin", admin["pk"])
    ensure_mailbox_gate()
    session = secrets.token_urlsafe(32)
    lines = [
        f"OAUTH_CLIENT_ID={bulwark.get('client_id') or bulwark_id}",
        "OAUTH_ISSUER_URL=https://example.net/application/o/bulwark/",
        f"SESSION_SECRET={session}",
        "JMAP_SERVER_URL=https://mail.example.net",
    ]
    if bulwark_secret:
        lines.insert(1, f"OAUTH_CLIENT_SECRET={bulwark_secret}")
    elif OUT.is_file() and "OAUTH_CLIENT_SECRET=" in OUT.read_text():
        for line in OUT.read_text().splitlines():
            if line.startswith("OAUTH_CLIENT_SECRET="):
                lines.insert(1, line)
                break
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n".join(lines) + "\n")
    OUT.chmod(0o600)
    print("authentik apps ready")
    print("issuer", f"{ISSUER_HOST}/application/o/stalwart-admin")
    print("bulwark client", bulwark.get("client_id") or bulwark_id)
    print("admin client", admin.get("client_id") or admin_id)


if __name__ == "__main__":
    main()
