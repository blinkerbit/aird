"""The Overview page: instance flags, hosting, uploads, sockets, Authentik sign-in, health.

The old ``/admin`` page saved everything in one form post that wrote each
worker's memory first and then the database, so one admin's stale form could
undo another's flag. Here every part saves on its own and the database comes
first; the worker's memory is reloaded from it.
"""

from __future__ import annotations

import logging
from typing import Any

import aird.constants as constants
from aird.next import flags as next_flags
from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import config_service, flag, ldap_on, text, whole
from aird.next.admin.errors import refuse
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

#: Instance flags, in the order the old Overview listed them.
INSTANCE_FLAGS: tuple[str, ...] = (
    "file_upload",
    "file_download",
    "file_edit",
    "file_rename",
    "file_delete",
    "file_share",
    "folder_create",
    "folder_delete",
    "super_search",
    "p2p_transfer",
    "favorites",
    "storage_quotas",
    "email_notifications",
    "aird_mail",
    "transfer_sendfile",
    "compression",
    "allow_simple_passwords",
    "abac_engine",
    "abac_audit_decisions",
    "webauthn",
    "webdav_server",
    "smb_server",
)
#: Plugin flags (who may use each plugin is set on the Plugins page).
PLUGIN_FLAGS: tuple[str, ...] = (
    "direct_messages",
    "voice_video",
    "gitlab_integration",
    "onedrive_backup",
    "onedrive_browser",
    "polls",
    "lists",
    "meet",
    "reminders",
    "blinks",
)
GROUPS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("instance", INSTANCE_FLAGS),
    ("plugin", PLUGIN_FLAGS),
    ("next", next_flags.ALL),
)
ALL_FLAGS: frozenset[str] = frozenset(name for _group, names in GROUPS for name in names)

#: Upload limits: body field -> (UPLOAD_CONFIG key, lowest, highest).
UPLOAD_FIELDS: dict[str, tuple[str, int, int]] = {
    "maxFileSizeMb": ("max_file_size_mb", 1, 10_485_760),
    "singleRequestMaxMb": ("single_request_max_mb", 0, 10_485_760),
    "rangeChunkMb": ("range_chunk_mb", 4, 200),
    "rangeUploadConcurrency": ("range_upload_concurrency", 1, 64),
    "wsChunkMb": ("ws_chunk_mb", 1, 200),
}
#: Socket limits: body field -> (WEBSOCKET_CONFIG key, lowest, highest).
SOCKET_FIELDS: dict[str, tuple[str, int, int]] = {
    "featureFlagsMaxConnections": ("feature_flags_max_connections", 1, 1000),
    "featureFlagsIdleTimeout": ("feature_flags_idle_timeout", 30, 7200),
    "fileStreamingMaxConnections": ("file_streaming_max_connections", 1, 1000),
    "fileStreamingIdleTimeout": ("file_streaming_idle_timeout", 30, 7200),
    "searchMaxConnections": ("search_max_connections", 1, 1000),
    "searchIdleTimeout": ("search_idle_timeout", 30, 7200),
}
_SOCKET_DEFAULTS = {
    "feature_flags_max_connections": 50,
    "feature_flags_idle_timeout": 600,
    "file_streaming_max_connections": 200,
    "file_streaming_idle_timeout": 300,
    "search_max_connections": 100,
    "search_idle_timeout": 180,
}
_UPLOAD_DEFAULTS = {
    "max_file_size_mb": 10240,
    "single_request_max_mb": 100,
    "range_chunk_mb": 90,
    "range_upload_concurrency": 16,
    "ws_chunk_mb": 90,
}


def _missing_library(name: str) -> str | None:
    """What a flag needs that this server lacks, or None."""
    try:
        if name == "webdav_server":
            from aird.network_share_manager import webdav_library_available

            return None if webdav_library_available() else "webdav_package"
        if name == "smb_server":
            from aird.network_share_manager import smb_library_available

            return None if smb_library_available() else "smb_package"
        if name == "direct_messages":
            from aird.plugins.chat import chat_library_available

            return None if chat_library_available() else "chat_package"
        if name == "voice_video":
            from aird.plugins.calls import calls_library_available

            return None if calls_library_available() else "calls_livekit"
        if name == "gitlab_integration":
            from aird.plugins.gitlab import gitlab_library_available

            return None if gitlab_library_available() else "gitlab_package"
    except Exception:
        logger.debug("library check for %s failed", name, exc_info=True)
        return f"{name}_package"
    return None


def current_flags(conn: Any) -> dict[str, bool]:
    """Every flag as stored: the database's value, else this worker's default."""
    from aird.db.config import load_feature_flags

    merged = {name: bool(value) for name, value in constants.FEATURE_FLAGS.items()}
    try:
        stored = load_feature_flags(conn) if conn is not None else {}
    except Exception:
        stored = {}
    merged.update({name: bool(value) for name, value in (stored or {}).items()})
    return merged


def flag_rows(conn: Any) -> list[dict[str, Any]]:
    values = current_flags(conn)
    rows = []
    for group, names in GROUPS:
        for name in names:
            needs = _missing_library(name)
            rows.append({"name": name, "group": group, "on": bool(values.get(name)), "needs": needs})
    return rows


def _upload_view() -> dict[str, Any]:
    config = constants.UPLOAD_CONFIG
    out: dict[str, Any] = {
        field: int(config.get(key, _UPLOAD_DEFAULTS[key]) or 0) for field, (key, _low, _high) in UPLOAD_FIELDS.items()
    }
    out["allowAllFileTypes"] = bool(config.get("allow_all_file_types"))
    return out


def _socket_view(conn: Any) -> dict[str, int]:
    from aird.db.config import load_websocket_config

    values = {**_SOCKET_DEFAULTS, **{key: int(value) for key, value in constants.WEBSOCKET_CONFIG.items()}}
    try:
        values.update({key: int(value) for key, value in (load_websocket_config(conn) or {}).items()})
    except Exception:
        logger.debug("websocket config not read", exc_info=True)
    return {field: int(values.get(key, _SOCKET_DEFAULTS[key])) for field, (key, _low, _high) in SOCKET_FIELDS.items()}


def _hosting_view(runtime: dict[str, Any]) -> dict[str, Any]:
    return {
        "profile": str(runtime.get("configuredProfile") or "open"),
        "effective": str(runtime.get("profile") or "open"),
        "locked": bool(runtime.get("environmentOverride")),
        "profiles": list(constants.TRANSFER_PROFILE_NAMES),
    }


def _extensions(handler: AdminJsonHandler) -> dict[str, Any]:
    allowed = config_service(handler).load_allowed_extensions(handler.conn) or set(constants.UPLOAD_ALLOWED_EXTENSIONS)
    known = set(constants.ALLOWED_UPLOAD_EXTENSIONS) | set(allowed)
    return {"allowed": sorted(allowed), "known": sorted(known)}


def authentik_view(conn: Any) -> dict[str, Any]:
    from aird.core.authentik_sso import load_authentik_sso, public_authentik_sso

    try:
        view = public_authentik_sso(load_authentik_sso(conn))
    except Exception:
        logger.debug("authentik sso config load failed", exc_info=True)
        view = public_authentik_sso({})
    return {
        "enabled": bool(view["enabled"]),
        "localLogin": bool(view["local_login"]),
        "usernameHeader": str(view["username_header"]),
        "nameHeader": str(view["name_header"]),
        "logoutUrl": str(view["logout_url"]),
        "passwordUrl": str(view["password_url"]),
        "secretSet": bool(view["secret_set"]),
    }


def _broadcast_runtime(runtime: dict[str, Any] | None) -> None:
    try:
        from aird.handlers.api_handlers import RuntimeConfigSocketHandler

        RuntimeConfigSocketHandler.send_updates(runtime or constants.get_effective_transfer_strategy())
    except Exception:
        logger.debug("runtime config broadcast failed", exc_info=True)


class SettingsHandler(AdminJsonHandler):
    """GET /api/admin/settings: what the Overview page shows."""

    def get(self) -> None:
        conn = self.conn
        cfg = config_service(self)
        runtime = cfg.get_runtime_config(conn)
        self.send_json(
            {
                "flags": flag_rows(conn),
                "hosting": _hosting_view(runtime),
                "upload": _upload_view(),
                "extensions": _extensions(self),
                "sockets": _socket_view(conn),
                "authentik": authentik_view(conn),
                "ldap": ldap_on(self),
            }
        )


class FlagHandler(AdminJsonHandler):
    """PUT /api/admin/flags/<name> {on}: turn one flag on or off."""

    def put(self, name: str) -> None:
        if name not in ALL_FLAGS:
            raise ApiError(404, "not_found", "unknown_flag")
        body = self.json_body()
        if not isinstance(body.get("on"), bool):
            raise ApiError(400, "bad_request", "on_missing")
        wanted = bool(body["on"])
        before = constants.FEATURE_FLAGS.get(name)
        try:
            result = config_service(self).apply_feature_flag(self.conn, name, wanted)
        except Exception:
            # apply_feature_flag sets this worker's copy before saving; put it back.
            constants.FEATURE_FLAGS[name] = bool(before)
            logger.exception("flag %s was not saved", name)
            raise ApiError(503, "unavailable", "not_saved") from None
        if not result.get("ok"):
            raise ApiError(404, "not_found", "unknown_flag")
        on = bool(current_flags(self.conn).get(name))
        notice = str(result.get("notice") or "") or None
        self.audit("feature_flag", f"{name}={'on' if on else 'off'}" + (f" ({notice})" if notice else ""))
        self.send_json({"name": name, "on": on, "notice": notice})


class HostingHandler(AdminJsonHandler):
    """PUT /api/admin/settings/hosting {profile}: the transfer profile; resets the upload tuning to its defaults."""

    def put(self) -> None:
        profile = text(self.json_body().get("profile")).lower()
        if profile not in constants.TRANSFER_PROFILE_NAMES:
            raise ApiError(400, "bad_request", "profile_invalid")
        if constants.transfer_profile_env_override():
            raise ApiError(409, "conflict", "profile_locked")
        conn = self.conn
        cfg = config_service(self)
        current = cfg.get_runtime_config(conn)
        if current.get("configuredProfile") != profile:
            preset = constants.TRANSFER_PROFILE_PRESETS[profile]
            upload = {key: int(value) for key, value in constants.UPLOAD_CONFIG.items()}
            max_mb = max(1, int(upload.get("max_file_size_mb", 10240)))
            direct = preset["single_request_max_mb"]
            upload["single_request_max_mb"] = max_mb if direct is None else min(max_mb, int(direct))
            upload["range_chunk_mb"] = int(preset["range_chunk_mb"])
            upload["range_upload_concurrency"] = int(preset["range_upload_concurrency"])
            cfg.save_upload_config(conn, upload)
            cfg.sync_upload_config_from_db(conn)
        runtime = cfg.save_transfer_profile(conn, profile)
        _broadcast_runtime(runtime)
        self.audit("hosting_profile", f"profile={profile}")
        self.send_json({"hosting": _hosting_view(runtime), "upload": _upload_view()})


class UploadHandler(AdminJsonHandler):
    """PUT /api/admin/settings/upload: size limits, chunking, and which file types may be uploaded."""

    def put(self) -> None:
        body = self.json_body()
        conn = self.conn
        cfg = config_service(self)
        cfg.sync_upload_config_from_db(conn)
        upload = {key: int(value) for key, value in constants.UPLOAD_CONFIG.items()}
        for field, (key, low, high) in UPLOAD_FIELDS.items():
            if field in body:
                upload[key] = whole(body[field], field, low=low, high=high)
        if upload.get("single_request_max_mb", 0) > upload["max_file_size_mb"]:
            upload["single_request_max_mb"] = upload["max_file_size_mb"]
        if "allowAllFileTypes" in body:
            upload["allow_all_file_types"] = 1 if flag(body["allowAllFileTypes"]) else 0
        chosen = None
        if "extensions" in body:
            raw = body["extensions"]
            if not isinstance(raw, list) or len(raw) > 500 or not all(isinstance(item, str) for item in raw):
                raise ApiError(400, "bad_request", "extension_invalid")
            from aird.core.upload_extensions import collect_upload_extensions

            chosen, error = collect_upload_extensions(raw, "")
            if error:
                raise refuse(error)
            if not chosen and not upload.get("allow_all_file_types"):
                raise ApiError(400, "bad_request", "extensions_empty")
        cfg.save_upload_config(conn, upload)
        cfg.sync_upload_config_from_db(conn)
        if chosen:
            cfg.save_allowed_extensions(conn, chosen)
            constants.UPLOAD_ALLOWED_EXTENSIONS = set(chosen)
        runtime = cfg.get_runtime_config(conn)
        _broadcast_runtime(runtime)
        changed = ", ".join(f"{field}={upload[key]}" for field, (key, _l, _h) in UPLOAD_FIELDS.items() if field in body)
        self.audit("upload_settings", changed + (f" types={len(chosen)}" if chosen else ""))
        self.send_json({"upload": _upload_view(), "extensions": _extensions(self), "hosting": _hosting_view(runtime)})


class SocketsHandler(AdminJsonHandler):
    """PUT /api/admin/settings/websocket: live-connection limits per kind."""

    def put(self) -> None:
        body = self.json_body()
        conn = self.conn
        view = _socket_view(conn)
        values = {key: view[field] for field, (key, _low, _high) in SOCKET_FIELDS.items()}
        for field, (key, low, high) in SOCKET_FIELDS.items():
            if field in body:
                values[key] = whole(body[field], field, low=low, high=high)
        cfg = config_service(self)
        cfg.save_websocket_config(conn, values)
        cfg.sync_websocket_config_from_db(conn)
        from aird.utils.util import invalidate_websocket_config_cache

        invalidate_websocket_config_cache()
        self.audit("websocket_settings", ", ".join(f"{field}={values[key]}" for field, (key, _l, _h) in SOCKET_FIELDS.items() if field in body))
        self.send_json({"sockets": _socket_view(conn)})


class AuthentikSsoHandler(AdminJsonHandler):
    """PUT /api/admin/authentik-sso: sign-in through Authentik's proxy headers.

    ``secret`` sets the shared secret (blank keeps it); ``clearSecret: true``
    removes it, which the old page could not do.
    """

    def put(self) -> None:
        from aird.core.authentik_sso import CONFIG_KEY, load_authentik_sso, merge_authentik_sso
        from aird.db.config import save_json_server_config

        body = self.json_body()
        names = {
            "enabled": "enabled",
            "localLogin": "local_login",
            "usernameHeader": "username_header",
            "nameHeader": "name_header",
            "logoutUrl": "logout_url",
            "passwordUrl": "password_url",
            "secret": "secret",
        }
        payload = {stored: body[field] for field, stored in names.items() if field in body}
        for key in ("name_header", "username_header", "logout_url", "password_url"):
            if key in payload and isinstance(payload[key], str) and len(payload[key]) > 512:
                raise ApiError(400, "bad_request", "too_long")
        conn = self.conn
        try:
            merged = merge_authentik_sso(load_authentik_sso(conn), payload)
        except ValueError as exc:
            raise refuse(str(exc)) from None
        if flag(body.get("clearSecret")):
            merged["secret"] = ""
        save_json_server_config(
            conn,
            CONFIG_KEY,
            {key: merged[key] for key in ("enabled", "username_header", "name_header", "logout_url", "password_url", "secret", "local_login")},
        )
        view = authentik_view(conn)
        self.audit(
            "authentik_sso",
            f"enabled={'on' if view['enabled'] else 'off'} local_login={'on' if view['localLogin'] else 'off'}"
            + (" secret=cleared" if flag(body.get("clearSecret")) else " secret=changed" if text(body.get("secret")) else ""),
        )
        self.send_json(view)


class HealthHandler(AdminJsonHandler):
    """GET /api/admin/health: each new-app package's own health report (never a secret)."""

    def get(self) -> None:
        from aird.next.core.health import reports

        try:
            found = reports(self.db_conn)
        except Exception:
            logger.exception("health reports failed")
            found = []
        self.send_json({"reports": [{"name": name, "data": data} for name, data in found]})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/settings", SettingsHandler),
        (r"/api/admin/flags/([a-z0-9_]{1,64})", FlagHandler),
        (r"/api/admin/settings/hosting", HostingHandler),
        (r"/api/admin/settings/upload", UploadHandler),
        (r"/api/admin/settings/websocket", SocketsHandler),
        (r"/api/admin/authentik-sso", AuthentikSsoHandler),
        (r"/api/admin/health", HealthHandler),
    ]
