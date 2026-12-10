"""Authentik admin API. Tokens stay in server_config and are not returned."""

from __future__ import annotations

import ipaddress
import json
import logging
import secrets
import sqlite3
from typing import Any

import requests

from aird.db.config import load_json_server_config, save_json_server_config
from aird.db.invites import normalize_email

logger = logging.getLogger(__name__)

CONFIG_KEY = "authentik_directory"
RELAY_KEY = "mail_relay"
_TOKEN_MAX = 512
_URL_MAX = 300


class AuthentikError(RuntimeError):
    pass


def default_directory() -> dict:
    return {
        "enabled": False,
        "base_url": "",
        "token": "",
        "flow_id": "",
        "webhook_token": "",
        "from_address": "",
        "public_base": "",
    }


def default_relay() -> dict:
    return {"username": "aird-relay", "password": "", "port": 2525}


def _clean_url(value: str) -> str:
    text = (value or "").strip().rstrip("/")
    if not text:
        return ""
    if len(text) > _URL_MAX or not (
        text.startswith("https://") or text.startswith("http://")
    ):
        raise ValueError("Authentik URL must be an http(s) address")
    return text


def _stored(conn, key: str) -> dict:
    raw_conn = getattr(conn, "_conn", conn)
    if not isinstance(raw_conn, sqlite3.Connection):
        return {}
    raw = load_json_server_config(conn, key)
    return raw if isinstance(raw, dict) else {}


def load_directory(conn) -> dict:
    raw = _stored(conn, CONFIG_KEY) if conn is not None else {}
    if not isinstance(raw, dict):
        raw = {}
    token = raw.get("token") if isinstance(raw.get("token"), str) else ""
    webhook = raw.get("webhook_token") if isinstance(raw.get("webhook_token"), str) else ""
    try:
        base = _clean_url(str(raw.get("base_url") or ""))
    except ValueError:
        base = ""
    return {
        "enabled": bool(raw.get("enabled")),
        "base_url": base,
        "token": token,
        "flow_id": str(raw.get("flow_id") or "").strip(),
        "webhook_token": webhook,
        "from_address": normalize_email(str(raw.get("from_address") or "")),
        "public_base": _stored_public_base(str(raw.get("public_base") or "")),
    }


def load_relay(conn) -> dict:
    raw = _stored(conn, RELAY_KEY) if conn is not None else {}
    if not isinstance(raw, dict):
        raw = {}
    try:
        port = int(raw.get("port") or 2525)
    except (TypeError, ValueError):
        port = 2525
    port = min(max(port, 1), 65535)
    username = str(raw.get("username") or "aird-relay").strip() or "aird-relay"
    password = raw.get("password") if isinstance(raw.get("password"), str) else ""
    return {"username": username, "password": password, "port": port}


def public_directory(conn) -> dict:
    cfg = load_directory(conn)
    relay = load_relay(conn)
    return {
        "enabled": cfg["enabled"],
        "base_url": cfg["base_url"],
        "flow_id": cfg["flow_id"],
        "from_address": cfg["from_address"],
        "public_base": cfg["public_base"],
        "token_set": bool(cfg["token"]),
        "webhook_token": cfg["webhook_token"],
        "relay_username": relay["username"],
        "relay_password": relay["password"],
        "relay_port": relay["port"],
    }


def directory_enabled(conn) -> bool:
    try:
        cfg = load_directory(conn)
    except Exception:
        return False
    return bool(cfg["enabled"] and cfg["base_url"] and cfg["token"])


def save_directory(conn, payload: dict) -> dict:
    current = load_directory(conn)
    relay = load_relay(conn)
    if not isinstance(payload, dict):
        raise ValueError("Invalid Authentik settings")
    enabled = bool(payload.get("enabled")) if "enabled" in payload else current["enabled"]
    base = _clean_url(str(payload.get("base_url") if "base_url" in payload else current["base_url"]))
    flow_id = str(payload.get("flow_id") if "flow_id" in payload else current["flow_id"] or "").strip()
    from_address = normalize_email(
        str(payload.get("from_address") if "from_address" in payload else current["from_address"])
    )
    public_base = _public_base(
        str(payload.get("public_base") if "public_base" in payload else current["public_base"])
    )
    token = current["token"]
    submitted = payload.get("token")
    if isinstance(submitted, str) and submitted.strip():
        if len(submitted.strip()) > _TOKEN_MAX:
            raise ValueError("Token is too long")
        token = submitted.strip()
    webhook = current["webhook_token"] or secrets.token_urlsafe(24)
    password = relay["password"] or secrets.token_urlsafe(24)
    try:
        port = int(payload.get("relay_port") or relay["port"])
    except (TypeError, ValueError):
        port = relay["port"]
    port = min(max(port, 1), 65535)
    if enabled and (not base or not token):
        raise ValueError("Authentik URL and token are required")
    save_json_server_config(
        conn,
        CONFIG_KEY,
        {
            "enabled": enabled,
            "base_url": base,
            "token": token,
            "flow_id": flow_id,
            "webhook_token": webhook,
            "from_address": from_address,
            "public_base": public_base,
        },
    )
    save_json_server_config(
        conn,
        RELAY_KEY,
        {"username": relay["username"], "password": password, "port": port},
    )
    return public_directory(conn)


def _stored_public_base(value: str) -> str:
    try:
        return _public_base(value)
    except ValueError:
        return ""


def _public_base(value: str) -> str:
    text = (value or "").strip().rstrip("/")
    if not text:
        return ""
    return _clean_url(text)


def _near_host(remote_ip: str) -> bool:
    try:
        addr = ipaddress.ip_address((remote_ip or "").strip())
    except ValueError:
        return False
    return bool(addr.is_loopback or addr.is_private)


def webhook_allowed(remote_ip: str, authorization: str, expected: str) -> bool:
    if not _near_host(remote_ip):
        return False
    supplied = (authorization or "").strip()
    prefix = "Bearer "
    if not supplied.startswith(prefix) or not expected:
        return False
    got = supplied[len(prefix) :].strip()
    return secrets.compare_digest(got.encode("utf-8"), expected.encode("utf-8"))


class AuthentikClient:
    def __init__(self, base_url: str, token: str, *, session: Any | None = None):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self._http = session or requests

    def _request(
        self, method: str, path: str, body: dict | None = None, *, timeout: float = 20
    ) -> Any:
        url = self.base_url + "/api/v3" + path
        try:
            resp = self._http.request(
                method,
                url,
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                },
                json=body,
                timeout=timeout,
            )
        except requests.RequestException as exc:
            logger.warning("Authentik request failed for %s", path)
            raise AuthentikError("Authentik could not be reached") from exc
        if resp.status_code >= 400:
            logger.warning("Authentik %s %s -> %s", method, path, resp.status_code)
            raise AuthentikError(_error_text(resp))
        if resp.status_code == 204 or not resp.content:
            return None
        try:
            return resp.json()
        except ValueError as exc:
            raise AuthentikError("Authentik returned an unreadable response") from exc

    def list_groups(self) -> list[dict]:
        return [
            {
                "pk": str(item.get("pk") or ""),
                "name": str(item.get("name") or ""),
                "is_superuser": bool(item.get("is_superuser")),
            }
            for item in _results(self._request("GET", "/core/groups/?page_size=200"))
            if item.get("pk")
        ]

    def list_roles(self) -> list[dict]:
        try:
            payload = self._request("GET", "/rbac/roles/?page_size=200")
        except AuthentikError:
            return []
        return [
            {"pk": str(item.get("pk") or ""), "name": str(item.get("name") or "")}
            for item in _results(payload)
            if item.get("pk")
        ]

    def get_user(self, username: str) -> dict | None:
        payload = self._request(
            "GET", "/core/users/?username=" + _query(username)
        )
        for item in _results(payload):
            if str(item.get("username") or "") == username:
                return item
        return None

    def list_users(self, *, timeout: float = 8) -> list[dict]:
        """Every Authentik user, read 200 at a time without their groups."""
        users: list[dict] = []
        page = 1
        for _ in range(_MAX_USER_PAGES):
            payload = self._request(
                "GET",
                f"/core/users/?ordering=pk&include_groups=false&page_size=200&page={page}",
                timeout=timeout,
            )
            users.extend(_results(payload))
            page = _next_page(payload)
            if not page:
                break
        return users

    def email_confirmed(self, user_pk: int, email: str) -> bool:
        """Did this person prove they own ``email``?

        Authentik saves an email authenticator device only after the code sent
        to that address was typed back, so a device for this user and address
        is the proof. The API has no ``confirmed`` field, so checking for it
        refused every enrollment. ``/authenticators/email/`` is the self-service
        list: it ignores ``?user=`` and shows other people's devices only to a
        superuser. So read the admin list and match user and address here.
        """
        address = normalize_email(email)
        wanted = int(user_pk)
        page = 1
        for _ in range(_MAX_DEVICE_PAGES):
            payload = self._request(
                "GET",
                f"/authenticators/admin/email/?ordering=pk&page_size=100&page={page}",
            )
            for item in _results(payload):
                owner = item.get("user")
                owner_pk = owner.get("pk") if isinstance(owner, dict) else owner
                try:
                    if int(owner_pk) != wanted:
                        continue
                except (TypeError, ValueError):
                    continue
                if normalize_email(str(item.get("email") or "")) == address:
                    return True
            page = _next_page(payload)
            if not page:
                return False
        return False

    def create_user(self, body: dict) -> dict:
        created = self._request("POST", "/core/users/", body)
        if not isinstance(created, dict) or created.get("pk") is None:
            raise AuthentikError("Authentik did not return the new user")
        return created

    def set_password(self, user_pk: int, password: str) -> None:
        self._request(
            "POST",
            f"/core/users/{int(user_pk)}/set_password/",
            {"password": password},
        )

    def delete_user(self, user_pk: int) -> None:
        self._request("DELETE", f"/core/users/{int(user_pk)}/")

    def update_user(self, user_pk: int, body: dict) -> None:
        self._request("PATCH", f"/core/users/{int(user_pk)}/", body)

    def create_service_account(self, name: str) -> dict:
        created = self._request(
            "POST",
            "/core/users/service_account/",
            {"name": name, "create_group": False, "expiring": False},
        )
        if not isinstance(created, dict) or not created.get("user_pk"):
            raise AuthentikError("Authentik did not return the service account")
        return created

    def create_invitation(self, *, name: str, email: str, flow_id: str, expires: str) -> str:
        created = self._request(
            "POST",
            "/stages/invitation/invitations/",
            {
                "name": name,
                "expires": expires,
                "fixed_data": {"email": email},
                "single_use": False,
                "flow": flow_id,
            },
        )
        if not isinstance(created, dict) or not created.get("pk"):
            raise AuthentikError("Authentik did not return the invitation")
        return str(created["pk"])

    def get_flow(self, flow_id: str) -> dict:
        fid = (flow_id or "").strip()
        if not fid:
            raise AuthentikError("Authentik enrollment flow was not found")
        try:
            found = self._request("GET", f"/flows/instances/{fid}/")
            if isinstance(found, dict) and found.get("slug"):
                return found
        except AuthentikError:
            pass
        for item in _results(self._request("GET", "/flows/instances/?page_size=200")):
            if str(item.get("pk") or "") == fid or str(item.get("slug") or "") == fid:
                if item.get("slug"):
                    return item
        raise AuthentikError("Authentik enrollment flow was not found")

    def delete_invitation(self, invite_pk: str) -> None:
        if invite_pk:
            self._request("DELETE", f"/stages/invitation/invitations/{invite_pk}/")


def client_from_conn(conn) -> AuthentikClient:
    cfg = load_directory(conn)
    if not directory_enabled(conn):
        raise AuthentikError("Authentik is not configured")
    return AuthentikClient(cfg["base_url"], cfg["token"])


_MAX_DEVICE_PAGES = 50
_MAX_USER_PAGES = 25


def _next_page(payload: Any) -> int:
    """Authentik gives the next page number, or 0 on the last page."""
    pagination = payload.get("pagination") if isinstance(payload, dict) else None
    if not isinstance(pagination, dict):
        return 0
    try:
        return max(0, int(pagination.get("next") or 0))
    except (TypeError, ValueError):
        return 0


def _results(payload: Any) -> list[dict]:
    if isinstance(payload, dict) and isinstance(payload.get("results"), list):
        return [item for item in payload["results"] if isinstance(item, dict)]
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    return []


def _query(value: str) -> str:
    from urllib.parse import quote

    return quote(value, safe="")


def _error_text(resp: requests.Response) -> str:
    try:
        data = resp.json()
    except ValueError:
        return "Authentik rejected the request"
    if isinstance(data, dict):
        detail = data.get("detail") or data.get("non_field_errors")
        if isinstance(detail, str) and detail.strip():
            return detail.strip()[:300]
        if isinstance(detail, list) and detail:
            return str(detail[0])[:300]
    return "Authentik rejected the request"


def password_is_set(user: dict) -> bool:
    """Active enrollment sets a password before the user is activated.

    When Authentik includes password_change_date, require it. Otherwise the
    active flag is the signal the flow uses after the password prompt.
    """
    if not isinstance(user, dict) or not user.get("is_active"):
        return False
    if "password_change_date" in user:
        return bool(user.get("password_change_date"))
    return True


def parse_attributes(raw: str) -> dict:
    text = (raw or "").strip() or "{}"
    if len(text) > 8192:
        raise ValueError("Attributes are too long")
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise ValueError("Attributes must be a JSON object") from exc
    if not isinstance(data, dict):
        raise ValueError("Attributes must be a JSON object")
    data.pop("email", None)
    data.pop("mail", None)
    return data


def valid_path(path: str) -> str:
    text = (path or "").strip() or "users"
    if text.startswith("/") or text.endswith("/") or "//" in text:
        raise ValueError("Path cannot start or end with a slash")
    if any(part == "" for part in text.split("/")):
        raise ValueError("Path cannot contain an empty segment")
    if len(text) > 200:
        raise ValueError("Path is too long")
    return text
