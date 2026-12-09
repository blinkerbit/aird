"""Admin calls to the staging Stalwart (stdlib only).

The admin is Stalwart's recovery admin from ``~/.config/aird-next/staging/admin.env``
(written by stalwart-up.sh, mode 600). Credentials are read here and never printed.

Everything this module changes is idempotent and scoped to the staging kit:

* ``kit.staging.test`` holds one admin account, ``aird-api``, whose API key is
  what each staging Aird uses as ``AIRD_STALWART_TOKEN`` (kept in
  ``aird-api.env``, mode 600).
* Remote delivery goes nowhere: a relay route ``nowhere`` points at a closed
  port on the container's own loopback, and the outbound strategy sends every
  non-local recipient to it. See ``prove_no_outbound.py``.
* Each checkout gets its own mail domain (``staging.test`` for ~/aird-next,
  ``s<slot>.staging.test`` for the others), so worktrees never share mailboxes.
"""

from __future__ import annotations

import base64
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

CONFIG = Path(os.environ.get("AIRD_STAGING_STATE", Path.home() / ".config/aird-next/staging"))
ADMIN_ENV = CONFIG / "admin.env"
API_ENV = CONFIG / "aird-api.env"
STALWART_URL = "http://127.0.0.1:28080"
KIT_DOMAIN = "kit.staging.test"
API_ACCOUNT = "aird-api"
API_KEY_DESCRIPTION = "aird-staging-kit"
NOWHERE_ROUTE = "nowhere"
NOWHERE_HOST = "127.0.0.1"
NOWHERE_PORT = 9
ROUTE_EXPRESSION = {
    "match": {"0": {"if": "is_local_domain(rcpt_domain)", "then": "'local'"}},
    "else": f"'{NOWHERE_ROUTE}'",
}
USING = ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"]


class StalwartAdminError(RuntimeError):
    pass


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def write_private(path: Path, text: str) -> None:
    """Write a file only its owner can read, replacing it atomically."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def _admin_auth() -> str:
    env = read_env(ADMIN_ENV)
    user = env.get("STALWART_ADMIN_USER", "")
    password = env.get("STALWART_ADMIN_PASSWORD", "")
    if not user or not password:
        raise StalwartAdminError(f"no staging admin credentials in {ADMIN_ENV}; run scripts/staging/stalwart-up.sh")
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


def http(method: str, path: str, *, body=None, auth: str | None = None, headers=None, raw: bytes | None = None,
         timeout: float = 30) -> tuple[int, dict, bytes]:
    """One request to the staging Stalwart. Returns (status, headers, body)."""
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req_headers = {"Authorization": auth or _admin_auth()}
    if body is not None:
        req_headers["Content-Type"] = "application/json"
    req_headers.update(headers or {})
    request = urllib.request.Request(STALWART_URL + path, data=data, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, dict(response.headers.items()), response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers.items()), exc.read()


def jmap(calls: list, *, auth: str | None = None, using: list[str] | None = None) -> list:
    status, _headers, payload = http("POST", "/jmap/", body={"using": using or USING, "methodCalls": calls}, auth=auth)
    if status != 200:
        raise StalwartAdminError(f"JMAP call failed with HTTP {status}")
    responses = json.loads(payload).get("methodResponses") or []
    for name, result, _cid in responses:
        if name == "error":
            raise StalwartAdminError(f"{result.get('type')}: {result.get('description', '')}")
    return responses


def call(method: str, args: dict, *, auth: str | None = None) -> dict:
    return jmap([[method, args, "c0"]], auth=auth)[0][1]


def get_all(kind: str, properties: list[str] | None = None, *, filter_: dict | None = None) -> list[dict]:
    query = {"filter": filter_} if filter_ else {}
    ids = call(f"x:{kind}/query", query).get("ids") or []
    if not ids:
        return []
    args: dict = {"ids": ids}
    if properties:
        args["properties"] = properties
    return call(f"x:{kind}/get", args).get("list") or []


def _check_set(result: dict, verb: str) -> None:
    failed = result.get(f"not{verb}")
    if failed:
        raise StalwartAdminError(f"{verb.lower()} failed: {json.dumps(failed)[:300]}")


def ensure_domain(name: str, description: str) -> str:
    for item in get_all("Domain", ["id", "name"]):
        if str(item.get("name", "")).lower() == name:
            return str(item["id"])
    result = call("x:Domain/set", {"create": {"d": {"name": name, "description": description}}})
    _check_set(result, "Created")
    return str(result["created"]["d"]["id"])


def find_domain(name: str) -> str | None:
    for item in get_all("Domain", ["id", "name"]):
        if str(item.get("name", "")).lower() == name:
            return str(item["id"])
    return None


def accounts_in_domain(domain_id: str) -> list[dict]:
    return [
        item
        for item in get_all("Account", ["id", "@type", "name", "domainId", "emailAddress"])
        if str(item.get("domainId")) == domain_id
    ]


def destroy_domain_accounts(domain: str) -> int:
    """Delete every account (people and shared mailboxes) in one checkout's domain."""
    if domain == KIT_DOMAIN or not domain.endswith("staging.test"):
        raise StalwartAdminError(f"refusing to empty {domain}")
    domain_id = find_domain(domain)
    if not domain_id:
        return 0
    accounts = accounts_in_domain(domain_id)
    users = [a["id"] for a in accounts if a.get("@type") != "Group"]
    groups = [a["id"] for a in accounts if a.get("@type") == "Group"]
    # People first: a group can only go once nobody is a member.
    for batch in (users, groups):
        if batch:
            _check_set(call("x:Account/set", {"destroy": batch}), "Destroyed")
    return len(users) + len(groups)


def destroy_domain(domain: str) -> None:
    destroy_domain_accounts(domain)
    domain_id = find_domain(domain)
    if domain_id:
        _check_set(call("x:Domain/set", {"destroy": [domain_id]}), "Destroyed")


def _api_account_id(domain_id: str) -> str:
    for item in accounts_in_domain(domain_id):
        if item.get("name") == API_ACCOUNT and item.get("@type") == "User":
            return str(item["id"])
    body = {
        "@type": "User",
        "name": API_ACCOUNT,
        "domainId": domain_id,
        "description": "Aird staging admin API (fake). Holds the API key staging Airds use.",
        "roles": {"@type": "Admin"},
        "permissions": {"@type": "Inherit"},
        "credentials": {},
        "aliases": {},
        "memberGroupIds": {},
    }
    result = call("x:Account/set", {"create": {"u": body}})
    _check_set(result, "Created")
    return str(result["created"]["u"]["id"])


def token_works(token: str) -> bool:
    if not token:
        return False
    try:
        status, _h, payload = http(
            "POST", "/jmap/", body={"using": USING, "methodCalls": [["x:Domain/query", {}, "a"]]},
            auth=f"Bearer {token}",
        )
    except OSError:
        return False
    if status != 200:
        return False
    responses = json.loads(payload).get("methodResponses") or []
    return bool(responses) and responses[0][0] == "x:Domain/query"


def ensure_api_token() -> str:
    """The admin API key staging Airds use. Made once, kept in aird-api.env (600)."""
    saved = read_env(API_ENV).get("AIRD_STALWART_TOKEN", "")
    if token_works(saved):
        return saved
    domain_id = ensure_domain(KIT_DOMAIN, "Aird staging kit: service accounts (fake)")
    account_id = _api_account_id(domain_id)
    # Drop keys this kit made before; their secrets are lost with the old file.
    try:
        old = call("x:ApiKey/query", {"accountId": account_id}).get("ids") or []
        if old:
            call("x:ApiKey/set", {"accountId": account_id, "destroy": old})
    except StalwartAdminError:
        pass
    result = call(
        "x:ApiKey/set",
        {
            "accountId": account_id,
            "create": {"k": {"description": API_KEY_DESCRIPTION, "permissions": {"@type": "Inherit"}, "allowedIps": {}}},
        },
    )
    _check_set(result, "Created")
    secret = str(result["created"]["k"].get("secret") or "")
    if not token_works(secret):
        raise StalwartAdminError("the new staging API key does not work")
    write_private(
        API_ENV,
        "# Admin API key for staging Airds (account aird-api@kit.staging.test). Never print it.\n"
        f"AIRD_STALWART_URL={STALWART_URL}\nAIRD_STALWART_TOKEN={secret}\n",
    )
    return secret


def ensure_no_outbound() -> bool:
    """Send every non-local recipient to a dead-end relay. True when something changed."""
    changed = False
    routes = get_all("MtaRoute", ["id", "name", "@type", "host", "port"])
    nowhere = next((r for r in routes if r.get("name") == NOWHERE_ROUTE), None)
    wanted = {
        "@type": "Relay",
        "description": "Staging: remote mail goes nowhere (a closed port on the container's own loopback)",
        "host": NOWHERE_HOST,
        "port": NOWHERE_PORT,
        "protocol": "smtp",
        "implicitTls": False,
        "allowInvalidCerts": False,
        "auth": {"@type": "None"},
    }
    if nowhere is None:
        _check_set(call("x:MtaRoute/set", {"create": {"r": {"name": NOWHERE_ROUTE, **wanted}}}), "Created")
        changed = True
    elif nowhere.get("@type") != "Relay" or nowhere.get("host") != NOWHERE_HOST or nowhere.get("port") != NOWHERE_PORT:
        update = {key: value for key, value in wanted.items() if key != "@type"}
        _check_set(call("x:MtaRoute/set", {"update": {nowhere["id"]: update}}), "Updated")
        changed = True
    strategy = call("x:MtaOutboundStrategy/get", {"ids": ["singleton"], "properties": ["route"]})["list"][0]
    if strategy.get("route") != ROUTE_EXPRESSION:
        _check_set(call("x:MtaOutboundStrategy/set", {"update": {"singleton": {"route": ROUTE_EXPRESSION}}}), "Updated")
        changed = True
    if changed:
        reload_settings()
    return changed


def outbound_state() -> dict:
    routes = get_all("MtaRoute", ["id", "name", "@type", "host", "port"])
    strategy = call("x:MtaOutboundStrategy/get", {"ids": ["singleton"], "properties": ["route"]})["list"][0]
    return {"route": strategy.get("route"), "routes": routes}


def reload_settings() -> None:
    result = call("x:Action/set", {"create": {"a": {"@type": "ReloadSettings"}}})
    _check_set(result, "Created")


def ensure_checkout_domain(domain: str, checkout: str) -> str:
    if domain == KIT_DOMAIN or not domain.endswith("staging.test"):
        raise StalwartAdminError(f"refusing to use {domain} for a checkout")
    return ensure_domain(domain, f"Aird staging kit: fake mail for {checkout}")


def queued_messages() -> list[dict]:
    return get_all("QueuedMessage")


def drop_queued(ids: list[str]) -> None:
    if ids:
        call("x:QueuedMessage/set", {"destroy": ids})
