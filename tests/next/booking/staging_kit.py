"""Principals for booking tests on the throwaway staging Stalwart.

Run ``python -m tests.next.booking.staging_kit`` (from the worktree, with the
test interpreter) to create, idempotently:

* the domain ``booking.test``;
* ``host@booking.test`` with an app password named "Aird" (the credential Aird
  keeps for every person), ``guest@booking.test`` (reads the emails a guest
  gets) and ``noreply@booking.test`` (the system sender).

Only the staging Stalwart is used: the URL must be 127.0.0.1 on a 28xxx port.
The admin password is read from ``~/.config/aird-next/staging/admin.env``; the
passwords made here go to ``booking.env`` beside it (mode 600). Nothing secret
is printed.
"""

from __future__ import annotations

import os
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit

import requests

STATE = Path(os.environ.get("AIRD_STAGING_STATE") or Path.home() / ".config/aird-next/staging")
ADMIN_ENV = STATE / "admin.env"
BOOKING_ENV = STATE / "booking.env"
DOMAIN = "booking.test"
PEOPLE = ("host", "guest", "noreply")


class StagingUnavailable(RuntimeError):
    pass


def _read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip()
    return values


def _write_env(path: Path, values: dict[str, str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "".join(f"{key}={value}\n" for key, value in sorted(values.items()))
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(path, 0o600)


def admin() -> tuple[str, tuple[str, str]]:
    env = _read_env(ADMIN_ENV)
    url = env.get("STALWART_URL", "")
    parts = urlsplit(url)
    if parts.hostname not in ("127.0.0.1", "::1") or not parts.port or not 28000 <= parts.port <= 28999:
        raise StagingUnavailable("staging Stalwart URL is missing or not a 127.0.0.1:28xxx address")
    user, password = env.get("STALWART_ADMIN_USER", ""), env.get("STALWART_ADMIN_PASSWORD", "")
    if not user or not password:
        raise StagingUnavailable("staging admin credentials are missing")
    return url.rstrip("/"), (user, password)


def _call(url: str, auth: tuple[str, str], calls: list) -> list:
    response = requests.post(
        f"{url}/jmap/",
        json={"using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], "methodCalls": calls},
        auth=auth,
        timeout=30,
    )
    response.raise_for_status()
    out = response.json().get("methodResponses") or []
    for name, result, _cid in out:
        if name == "error":
            raise StagingUnavailable(f"staging Stalwart refused: {result.get('type')}")
    return out


def _ids(url: str, auth: tuple[str, str], method: str, args: dict) -> list[str]:
    return [str(i) for i in _call(url, auth, [[method, args, "q"]])[0][1].get("ids") or []]


def _get(url: str, auth: tuple[str, str], kind: str, props: list[str]) -> list[dict]:
    ids = _ids(url, auth, f"x:{kind}/query", {})
    if not ids:
        return []
    return list(_call(url, auth, [[f"x:{kind}/get", {"ids": ids, "properties": props}, "g"]])[0][1].get("list") or [])


def ensure() -> dict[str, str]:
    """Create what is missing; return the booking.env values (secrets included)."""
    url, auth = admin()
    values = _read_env(BOOKING_ENV)
    domains = {str(d.get("name")): str(d.get("id")) for d in _get(url, auth, "Domain", ["id", "name"])}
    domain_id = domains.get(DOMAIN)
    if not domain_id:
        created = _call(url, auth, [["x:Domain/set", {"create": {"d1": {"name": DOMAIN}}}, "c"]])
        domain_id = str(created[0][1]["created"]["d1"]["id"])
    accounts = {
        str(a.get("emailAddress") or "").lower(): str(a.get("id"))
        for a in _get(url, auth, "Account", ["id", "emailAddress"])
    }
    for person in PEOPLE:
        address = f"{person}@{DOMAIN}"
        key = f"{person.upper()}_PASSWORD"
        if address in accounts and values.get(key):
            values[f"{person.upper()}_ID"] = accounts[address]
            continue
        password = secrets.token_urlsafe(24)
        if address in accounts:
            account_id = accounts[address]
            _call(url, auth, [["x:Account/set", {"update": {account_id: {"credentials/0/secret": password}}}, "u"]])
        else:
            body = {
                "@type": "User", "name": person, "domainId": domain_id, "description": person,
                "credentials": {"0": {"@type": "Password", "secret": password}},
                "roles": {"@type": "User"}, "permissions": {"@type": "Inherit"},
                "quotas": {"maxDiskQuota": 100 * 1024 * 1024},
                "encryptionAtRest": {"@type": "Disabled"}, "aliases": {}, "memberGroupIds": {},
            }
            created = _call(url, auth, [["x:Account/set", {"create": {"u1": body}}, "c"]])
            account_id = str(created[0][1]["created"]["u1"]["id"])
        values[key] = password
        values[f"{person.upper()}_ID"] = account_id
        values.pop("HOST_AIRD_SECRET", None) if person == "host" else None
    if not values.get("HOST_AIRD_SECRET"):
        created = _call(url, auth, [[
            "x:AppPassword/set",
            {"accountId": values["HOST_ID"], "create": {"p1": {
                "description": "Aird", "permissions": {"@type": "Inherit"}, "allowedIps": {},
            }}},
            "p",
        ]])
        values["HOST_AIRD_SECRET"] = str(created[0][1]["created"]["p1"]["secret"])
    values["STALWART_URL"] = url
    values["DOMAIN"] = DOMAIN
    _write_env(BOOKING_ENV, values)
    return values


def load() -> dict[str, str]:
    """booking.env values, or StagingUnavailable when the kit has not run."""
    values = _read_env(BOOKING_ENV)
    if not values.get("HOST_AIRD_SECRET"):
        raise StagingUnavailable("run python -m tests.next.booking.staging_kit first")
    admin()  # re-check the URL guard
    return values


if __name__ == "__main__":
    try:
        got = ensure()
    except (StagingUnavailable, requests.RequestException) as exc:
        print(f"booking staging kit: {exc}", file=sys.stderr)
        sys.exit(1)
    print("booking staging kit ready:", ", ".join(f"{p}@{DOMAIN}" for p in PEOPLE), f"(secrets in {BOOKING_ENV})")
