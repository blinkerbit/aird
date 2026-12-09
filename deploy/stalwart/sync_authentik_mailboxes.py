"""Retired. It created example.net mailboxes for Authentik users in the aird group.

Only Aird creates mailboxes now (README, "Who gets a mailbox"). This sync made
one for any Authentik user in those groups, such as akadmin, outside Aird's
record. aird-mail-sync.timer is disabled, and running this only exits.
"""

from __future__ import annotations

import json
import re
import ssl
import urllib.request
from pathlib import Path

EDGE = Path("/opt/edge/.env")
MAIL = Path("/opt/aird-home/mail.env")
AUTHENTIK = "http://127.0.0.1:19000"
GROUPS = ("aird", "authentik Admins")
QUOTA = 2 * 1024 * 1024 * 1024
LOCAL = re.compile(r"[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?")


def _env(path: Path) -> dict[str, str]:
    out = {}
    for line in path.read_text().splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key] = value
    return out


def _authentik(token: str, path: str) -> dict:
    req = urllib.request.Request(
        AUTHENTIK + path,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def _jmap(url: str, token: str, method: str, arguments: dict) -> dict:
    body = json.dumps(
        {
            "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
            "methodCalls": [[method, arguments, "c0"]],
        }
    ).encode()
    req = urllib.request.Request(
        url.rstrip("/") + "/jmap/",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    ctx = ssl._create_unverified_context() if url.startswith("https://127.") or url.startswith("https://localhost") else None
    with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
        data = json.load(resp)
    name, result, _cid = data["methodResponses"][0]
    if name == "error":
        raise RuntimeError(str(result.get("description") or result.get("type") or "mail server rejected the request"))
    return result


def _local(username: str) -> str:
    local = (username or "").split("@", 1)[0].strip().lower()
    if not LOCAL.fullmatch(local):
        return ""
    return local


def _members(token: str) -> list[str]:
    wanted = set(GROUPS)
    data = _authentik(token, "/api/v3/core/users/?page_size=200")
    names = []
    for user in data.get("results") or []:
        if not user.get("is_active"):
            continue
        if str(user.get("type") or "").endswith("service_account"):
            continue
        groups = set()
        for group in user.get("groups_obj") or []:
            groups.add(group.get("name") if isinstance(group, dict) else str(group))
        if not groups & wanted:
            continue
        local = _local(str(user.get("username") or ""))
        if local:
            names.append(local)
    return sorted(set(names))


def _domain_id(url: str, token: str) -> str:
    ids = _jmap(url, token, "x:Domain/query", {}).get("ids") or []
    got = _jmap(url, token, "x:Domain/get", {"ids": ids})
    for item in got.get("list") or []:
        if str(item.get("name") or "").lower() == "example.net":
            return str(item["id"])
    raise RuntimeError("example.net is not on the mail server")


def _account_id(url: str, token: str, address: str) -> str | None:
    try:
        ids = _jmap(url, token, "x:Account/query", {"filter": {"email": address}}).get("ids") or []
    except RuntimeError:
        ids = _jmap(url, token, "x:Account/query", {}).get("ids") or []
    if not ids:
        return None
    got = _jmap(url, token, "x:Account/get", {"ids": ids})
    for item in got.get("list") or []:
        if str(item.get("emailAddress") or "").lower() == address and item.get("@type") == "User":
            return str(item.get("id") or "") or None
    return None


def ensure(url: str, token: str, domain_id: str, local: str) -> str:
    address = f"{local}@example.net"
    if _account_id(url, token, address):
        return "exists"
    created = _jmap(
        url,
        token,
        "x:Account/set",
        {
            "create": {
                "u1": {
                    "@type": "User",
                    "name": local,
                    "domainId": domain_id,
                    "description": local,
                    "roles": {"@type": "User"},
                    "permissions": {"@type": "Inherit"},
                    "quotas": {"maxDiskQuota": QUOTA},
                    "encryptionAtRest": {"@type": "Disabled"},
                    "aliases": {},
                    "memberGroupIds": {},
                }
            }
        },
    )
    if created.get("notCreated"):
        raise RuntimeError(f"{address} was not created")
    return "created"


def main() -> None:
    edge = _env(EDGE)
    mail = _env(MAIL)
    url = mail["AIRD_STALWART_URL"]
    mail_token = mail["AIRD_STALWART_TOKEN"]
    domain_id = _domain_id(url, mail_token)
    for local in _members(edge["AUTHENTIK_BOOTSTRAP_TOKEN"]):
        print(f"{local}@example.net", ensure(url, mail_token, domain_id, local))


if __name__ == "__main__":
    raise SystemExit("Retired: only Aird creates mailboxes. See deploy/stalwart/README.md.")
