"""The Plugins page: who may use each plugin, and the settings of OneDrive and GitLab.

The old page saved every plugin's access and settings in one form, so a typo
in one GitLab board wiped all boards and a missing field reset a plugin to
"none". Each plugin saves on its own here, and a bad board is refused with
its position instead of being dropped. OneDrive's host sync (folder maps,
rules, status) keeps using ``/api/onedrive-host/*``.
"""

from __future__ import annotations

import logging
import re
from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import flag, text, usernames, whole
from aird.next.admin.errors import refuse
from aird.next.admin.settings import current_flags
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

_CLIENT_RE = re.compile(r"^[0-9a-fA-F-]{8,80}$")
_TENANT_NAMES = frozenset({"common", "consumers", "organizations"})
_ENV_RE = re.compile(r"^[A-Za-z_]\w{0,63}$")
_TOKEN_MAX = 16 * 1024


def _catalog() -> list[dict[str, Any]]:
    from aird.plugins.access import catalog

    return catalog()


def _plugin(plugin_id: str) -> dict[str, Any]:
    found = next((item for item in _catalog() if item["id"] == plugin_id), None)
    if found is None:
        raise ApiError(404, "not_found", "plugin")
    return found


def _access(conn: Any, item: dict[str, Any], flags: dict[str, bool]) -> dict[str, Any]:
    from aird.plugins.access import get_assignment

    assignment = get_assignment(conn, item["id"])
    return {
        "id": str(item["id"]),
        "label": str(item.get("label") or item["id"]),
        "flag": str(item.get("flag") or ""),
        "flagOn": bool(flags.get(str(item.get("flag") or ""))),
        "available": bool(item.get("available")),
        "audience": "admin" if item.get("audience") == "admin" else "user",
        "href": str(item.get("href") or "") or None,
        "scope": str(assignment.get("scope") or "none"),
        "usernames": [str(name) for name in assignment.get("usernames") or []],
    }


def onedrive_json(conn: Any) -> dict[str, Any]:
    from aird.plugins.onedrive.settings import get_settings

    cfg = get_settings(conn)
    return {
        "rootPath": str(cfg.get("root_path") or ""),
        "syncIntervalMinutes": int(cfg.get("sync_interval_minutes") or 10),
        "authSource": str(cfg.get("auth_source") or "device"),
        "clientId": str(cfg.get("client_id") or ""),
        "tenant": str(cfg.get("tenant") or "common"),
        "tokenEnvVar": str(cfg.get("token_env_var") or ""),
        "tokenConfigured": bool(cfg.get("token_configured")),
        "tokenStatus": str(cfg.get("token_status_detail") or ""),
        "storedTokenSet": bool(cfg.get("stored_token_configured")),
        "devicePending": bool(cfg.get("device_pending")),
        "deviceCode": str(cfg.get("device_user_code") or "") or None,
        "deviceUrl": str(cfg.get("device_verification_uri") or "") or None,
    }


def onedrive_browser_json(conn: Any) -> dict[str, Any]:
    from aird.plugins.onedrive_browser.settings import get_settings

    cfg = get_settings(conn)
    return {"clientId": str(cfg.get("client_id") or ""), "tenant": str(cfg.get("tenant") or "common")}


def gitlab_json(conn: Any) -> dict[str, Any]:
    from aird.plugins.gitlab.settings import get_settings

    cfg = get_settings(conn)
    return {
        "defaultHost": str(cfg.get("default_host") or ""),
        "boards": [
            {
                "label": str(board.get("label") or ""),
                "host": str(board.get("gitlab_host") or ""),
                "issuesProject": str(board.get("issues_project") or ""),
                "codeProject": str(board.get("code_project") or ""),
                "boardId": board.get("board_iid") if isinstance(board.get("board_iid"), int) else None,
            }
            for board in cfg.get("boards") or []
        ],
        "tokenSource": str(cfg.get("token_source") or "env"),
        "tokenEnvVar": str(cfg.get("token_env_var") or ""),
        "tokenConfigured": bool(cfg.get("token_configured")),
        "tokenStatus": str(cfg.get("token_status_detail") or ""),
        "storedTokenSet": bool(cfg.get("stored_token_configured")),
    }


def _client_id(value: Any, field: str = "clientId") -> str:
    cleaned = text(value, 200)
    if cleaned and not _CLIENT_RE.fullmatch(cleaned):
        raise ApiError(400, "bad_request", f"value_invalid:{field}")
    return cleaned


def _tenant(value: Any) -> str:
    """common, consumers, organizations or a tenant id: what the settings store keeps (it turns anything else into common)."""
    cleaned = text(value, 200) or "common"
    if cleaned.lower() in _TENANT_NAMES:
        return cleaned.lower()
    if not _CLIENT_RE.fullmatch(cleaned):
        raise ApiError(400, "bad_request", "value_invalid:tenant")
    return cleaned


def _env_var(value: Any) -> str:
    cleaned = text(value, 200)
    if cleaned and not _ENV_RE.fullmatch(cleaned):
        raise ApiError(400, "bad_request", "value_invalid:tokenEnvVar")
    return cleaned


def _secret(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > _TOKEN_MAX:
        raise ApiError(400, "bad_request", "token_long")
    return value.strip()


class PluginsHandler(AdminJsonHandler):
    """GET /api/admin/plugins: each plugin with its access and settings."""

    def get(self) -> None:
        conn = self.conn
        flags = current_flags(conn)
        self.send_json(
            {
                "plugins": [_access(conn, item, flags) for item in _catalog()],
                "usernames": usernames(conn),
                "onedrive": onedrive_json(conn),
                "onedriveBrowser": onedrive_browser_json(conn),
                "gitlab": gitlab_json(conn),
            }
        )


class AccessHandler(AdminJsonHandler):
    """PUT /api/admin/plugins/<id>/access {scope, usernames}: none, everyone, or the people named."""

    def put(self, plugin_id: str) -> None:
        from aird.constants.input_limits import PLUGIN_MAX_USERNAMES, PLUGIN_USERNAME_MAX_LEN
        from aird.plugins.access import SCOPES, set_assignment

        item = _plugin(plugin_id)
        body = self.json_body()
        scope = text(body.get("scope"))
        if scope not in SCOPES:
            raise ApiError(400, "bad_request", "scope_invalid")
        raw = body.get("usernames") or []
        if not isinstance(raw, list) or not all(isinstance(name, str) for name in raw):
            raise ApiError(400, "bad_request", "usernames_invalid")
        names = list(dict.fromkeys(name.strip() for name in raw if name.strip()))
        if any(len(name) > PLUGIN_USERNAME_MAX_LEN for name in names):
            raise ApiError(400, "bad_request", "usernames_invalid")
        if len(names) > PLUGIN_MAX_USERNAMES:
            raise ApiError(400, "bad_request", "too_many_names")
        if scope == "users" and not names:
            raise ApiError(400, "bad_request", "usernames_missing")
        conn = self.conn
        known = set(usernames(conn))
        unknown = [name for name in names if name not in known]
        try:
            set_assignment(conn, plugin_id, scope, names)
        except ValueError as exc:
            raise refuse(str(exc)) from None
        self.audit("plugin_access", f"{plugin_id} scope={scope}" + (f" users={len(names)}" if scope == "users" else ""))
        self.send_json({"plugin": _access(conn, item, current_flags(conn)), "unknown": unknown if scope == "users" else []})


class OneDriveHandler(AdminJsonHandler):
    """PUT /api/admin/plugins/onedrive: the host backup's Microsoft Graph sign-in and schedule."""

    def put(self) -> None:
        from aird.plugins.onedrive.settings import clear_token_blob, save_settings, save_stored_access_token

        body = self.json_body()
        conn = self.conn
        source = text(body.get("authSource") or "device")
        if source not in ("device", "env", "stored"):
            raise ApiError(400, "bad_request", "value_invalid:authSource")
        settings: dict[str, Any] = {"auth_source": source}
        if "rootPath" in body:
            settings["root_path"] = text(body.get("rootPath"), 512)
        if "syncIntervalMinutes" in body:
            settings["sync_interval_minutes"] = whole(body.get("syncIntervalMinutes"), "syncIntervalMinutes", low=5, high=1440)
        if "clientId" in body:
            settings["client_id"] = _client_id(body.get("clientId"))
        if "tenant" in body:
            settings["tenant"] = _tenant(body.get("tenant"))
        if "tokenEnvVar" in body:
            settings["token_env_var"] = _env_var(body.get("tokenEnvVar"))
        token = _secret(body.get("token"))
        save_settings(conn, **settings)
        changes = []
        if flag(body.get("clearToken")):
            clear_token_blob(conn)
            changes.append("token cleared")
        if token:
            try:
                save_stored_access_token(conn, token)
            except ValueError as exc:
                raise refuse(str(exc)) from None
            changes.append("token saved")
        self.audit("plugin_settings", "onedrive" + (" " + ", ".join(changes) if changes else ""))
        self.send_json(onedrive_json(conn))


class OneDriveDeviceHandler(AdminJsonHandler):
    """POST /api/admin/plugins/onedrive/device: start the device sign-in; .../device/poll: check it."""

    def post(self, step: str | None = None) -> None:
        from aird.plugins.onedrive.auth import OneDriveAuthError, poll_device_flow, start_device_flow
        from aird.plugins.onedrive.settings import (
            clear_device_pending,
            get_settings,
            load_device_pending,
            save_device_pending,
            save_device_tokens,
        )

        conn = self.conn
        cfg = get_settings(conn)
        if not step:
            try:
                started = start_device_flow(cfg["client_id"], cfg["tenant"])
            except OneDriveAuthError as exc:
                raise refuse(str(exc)) from None
            save_device_pending(conn, started)
            self.audit("plugin_settings", "onedrive device sign-in started")
            self.send_json(
                {
                    "state": "pending",
                    "userCode": str(started.get("user_code") or ""),
                    "verificationUrl": str(started.get("verification_uri") or ""),
                    "interval": int(started.get("interval") or 5),
                    "expiresIn": int(started.get("expires_in") or 900),
                }
            )
            return
        device_code = load_device_pending(conn).get("device_code")
        if not device_code:
            raise ApiError(409, "conflict", "no_device_login")
        try:
            tokens = poll_device_flow(cfg["client_id"], cfg["tenant"], device_code)
        except OneDriveAuthError as exc:
            if getattr(exc, "pending", False):
                self.send_json({"state": "pending"})
                return
            clear_device_pending(conn)
            raise refuse(str(exc)) from None
        save_device_tokens(conn, tokens)
        try:
            from aird.plugins.onedrive_host.token_store import save_file_token
            from aird.plugins.onedrive_host.watcher import reload_watchers

            save_file_token(tokens)
            reload_watchers(conn)
        except Exception:
            logger.warning("OneDrive host sync did not pick up the new sign-in", exc_info=True)
        self.audit("plugin_settings", "onedrive device sign-in finished")
        self.send_json({"state": "done"})


class OneDriveBrowserHandler(AdminJsonHandler):
    """PUT /api/admin/plugins/onedrive-browser {clientId, tenant}: the Azure app people sign in with."""

    def put(self) -> None:
        from aird.plugins.onedrive_browser.settings import save_settings

        body = self.json_body()
        conn = self.conn
        save_settings(conn, client_id=_client_id(body.get("clientId")), tenant=_tenant(body.get("tenant")))
        self.audit("plugin_settings", "onedrive_browser")
        self.send_json(onedrive_browser_json(conn))


class GitLabHandler(AdminJsonHandler):
    """PUT /api/admin/plugins/gitlab: the token and the boards on the GitLab page."""

    def put(self) -> None:
        from aird.plugins.gitlab.settings import (
            MAX_BOARDS,
            clear_stored_token,
            normalize_boards,
            save_settings,
            save_stored_token,
        )

        body = self.json_body()
        conn = self.conn
        settings: dict[str, Any] = {}
        if "defaultHost" in body:
            settings["default_host"] = text(body.get("defaultHost"), 256)
        if "tokenSource" in body:
            source = text(body.get("tokenSource"))
            if source not in ("env", "stored"):
                raise ApiError(400, "bad_request", "value_invalid:tokenSource")
            settings["token_source"] = source
        if "tokenEnvVar" in body:
            settings["token_env_var"] = _env_var(body.get("tokenEnvVar"))
        if "boards" in body:
            raw = body.get("boards")
            if not isinstance(raw, list):
                raise ApiError(400, "bad_request", "boards_invalid")
            if len(raw) > MAX_BOARDS:
                raise ApiError(400, "bad_request", "too_many_boards")
            boards = []
            for index, item in enumerate(raw):
                if not isinstance(item, dict):
                    raise ApiError(400, "bad_request", f"board_invalid:{index + 1}")
                board = {
                    "label": text(item.get("label"), 200),
                    "gitlab_host": text(item.get("host"), 256) or settings.get("default_host") or "",
                    "issues_project": text(item.get("issuesProject"), 256),
                    "code_project": text(item.get("codeProject"), 256),
                    "board_iid": item.get("boardId"),
                }
                if not board["gitlab_host"]:
                    board.pop("gitlab_host")
                board_id = board["board_iid"]
                if board_id not in (None, ""):
                    if isinstance(board_id, bool) or not str(board_id).strip().isdigit() or not 1 <= int(str(board_id)) <= 10_000_000:
                        raise ApiError(400, "bad_request", f"board_invalid:{index + 1}")
                    board["board_iid"] = int(str(board_id))
                if not normalize_boards([board]):
                    raise ApiError(400, "bad_request", f"board_invalid:{index + 1}")
                boards.append(board)
            settings["boards"] = boards
        token = _secret(body.get("token"))
        save_settings(conn, **settings)
        changes = []
        if flag(body.get("clearToken")):
            clear_stored_token(conn)
            changes.append("token cleared")
        if token:
            try:
                save_stored_token(conn, token)
            except ValueError as exc:
                raise refuse(str(exc)) from None
            changes.append("token saved")
        self.audit("plugin_settings", "gitlab" + (" " + ", ".join(changes) if changes else ""))
        self.send_json(gitlab_json(conn))


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/plugins", PluginsHandler),
        (r"/api/admin/plugins/onedrive", OneDriveHandler),
        (r"/api/admin/plugins/onedrive/device", OneDriveDeviceHandler),
        (r"/api/admin/plugins/onedrive/device/(poll)", OneDriveDeviceHandler),
        (r"/api/admin/plugins/onedrive-browser", OneDriveBrowserHandler),
        (r"/api/admin/plugins/gitlab", GitLabHandler),
        (r"/api/admin/plugins/([a-z0-9_]{1,64})/access", AccessHandler),
    ]
