"""Network shares (SMB and WebDAV servers for a folder) and user paths (host folders in people's Files).

Same functions as the old pages (aird.services.network_share_service,
aird.db.user_mounts), with these fixes: a share's password never leaves the
server, a name or port already used by another share is refused, the start
result is reported, and assigning a path to several people is all or nothing.
"""

from __future__ import annotations

import logging
import os
import secrets
import socket
from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import flag, stamp, text, usernames, whole
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

NAME_MAX = 120
FOLDER_MAX = 2048
_SHARE_ID = r"[A-Za-z0-9_-]{1,64}"


def _share_service(handler: AdminJsonHandler) -> Any:
    service = handler.get_service("network_share_service")
    if service is None:
        from aird.services.network_share_service import NetworkShareService

        service = NetworkShareService()
    return service


def _protocols() -> dict[str, Any]:
    from aird.network_share_manager import (
        is_smb_server_available,
        is_webdav_server_available,
        smb_library_available,
        webdav_library_available,
    )

    return {
        "smb": bool(is_smb_server_available()),
        "webdav": bool(is_webdav_server_available()),
        "smbInstalled": bool(smb_library_available()),
        "webdavInstalled": bool(webdav_library_available()),
    }


def server_host() -> str:
    """The host name the mount commands use (as the old page)."""
    try:
        host = socket.getfqdn()
        if host in ("localhost", "localhost.localdomain", ""):
            host = socket.gethostbyname(socket.gethostname())
        return host or "127.0.0.1"
    except OSError:
        return "127.0.0.1"


def share_json(share: dict[str, Any], manager: Any) -> dict[str, Any]:
    running = False
    if manager is not None:
        try:
            running = bool(manager.is_running(str(share["id"])))
        except Exception:
            running = False
    return {
        "id": str(share["id"]),
        "name": str(share.get("name") or ""),
        "folderPath": str(share.get("folder_path") or ""),
        "protocol": "smb" if share.get("protocol") == "smb" else "webdav",
        "port": int(share.get("port") or 0),
        "username": str(share.get("username") or ""),
        "enabled": bool(share.get("enabled")),
        "readOnly": bool(share.get("read_only")),
        "running": running,
        "createdAt": stamp(share.get("created_at")),
    }


def _shares(handler: AdminJsonHandler) -> list[dict[str, Any]]:
    return list(_share_service(handler).list_all(handler.conn) or [])


def _find(handler: AdminJsonHandler, share_id: str) -> dict[str, Any]:
    from aird.db.network_shares import get_network_share

    found = get_network_share(handler.conn, share_id)
    if not found:
        raise ApiError(404, "not_found", "share")
    return found


def _protocol_ready(protocol: str) -> None:
    ready = _protocols()
    if protocol == "smb" and not ready["smb"]:
        raise ApiError(409, "conflict", "smb_unavailable")
    if protocol == "webdav" and not ready["webdav"]:
        raise ApiError(409, "conflict", "webdav_unavailable")


class SharesHandler(AdminJsonHandler):
    """GET /api/admin/network-shares; POST makes one and starts it."""

    def get(self) -> None:
        manager = self.network_share_manager
        self.send_json(
            {
                "shares": [share_json(item, manager) for item in _shares(self)],
                "protocols": _protocols(),
                "host": server_host(),
            }
        )

    def post(self) -> None:
        body = self.json_body()
        name = text(body.get("name"), NAME_MAX)
        folder = text(body.get("folderPath"), FOLDER_MAX)
        username = text(body.get("username"), 128)
        password = body.get("password")
        if not isinstance(password, str) or len(password) > 1024:
            raise ApiError(400, "bad_request", "fields_required")
        password = password.strip()
        protocol = text(body.get("protocol") or "webdav").lower()
        read_only = flag(body.get("readOnly"))
        if not name or not folder or not username or not password:
            raise ApiError(400, "bad_request", "fields_required")
        if protocol not in ("smb", "webdav"):
            raise ApiError(400, "bad_request", "protocol_invalid")
        port = whole(body.get("port"), "port", low=1, high=65535, default=4455 if protocol == "smb" else 8443)
        _protocol_ready(protocol)
        if not os.path.isdir(folder):
            raise ApiError(400, "bad_request", "folder_missing")
        existing = _shares(self)
        if any(str(item.get("name") or "").casefold() == name.casefold() for item in existing):
            raise ApiError(409, "conflict", "name_taken")
        if any(int(item.get("port") or 0) == port for item in existing):
            raise ApiError(409, "conflict", "port_taken")
        share_id = secrets.token_urlsafe(8)
        service = _share_service(self)
        if not service.create(self.conn, share_id, name, folder, protocol, port, username, password, read_only):
            raise ApiError(503, "unavailable", "not_saved")
        started = False
        manager = self.network_share_manager
        if manager is not None:
            created = next((item for item in service.list_all(self.conn) if str(item["id"]) == share_id), None)
            try:
                started = bool(created and manager.start_share(created))
            except Exception:
                logger.warning("network share %s did not start", share_id, exc_info=True)
        self.audit("network_share_create", f"name={name} protocol={protocol} port={port} folder={folder}")
        self.send_json({"share": share_json(_find(self, share_id), manager), "started": started}, status=201)


class ShareHandler(AdminJsonHandler):
    """PATCH /api/admin/network-shares/<id> {enabled}: start or stop it; DELETE removes it."""

    def patch(self, share_id: str) -> None:
        share = _find(self, share_id)
        body = self.json_body()
        if not isinstance(body.get("enabled"), bool):
            raise ApiError(400, "bad_request", "enabled_missing")
        enabled = bool(body["enabled"])
        if enabled:
            _protocol_ready(str(share.get("protocol") or "webdav"))
        if not _share_service(self).update(self.conn, share_id, enabled=enabled):
            raise ApiError(503, "unavailable", "not_saved")
        manager = self.network_share_manager
        started = False
        if manager is not None:
            try:
                if enabled:
                    started = bool(manager.start_share(_find(self, share_id)))
                else:
                    manager.stop_share(share_id)
            except Exception:
                logger.warning("network share %s did not %s", share_id, "start" if enabled else "stop", exc_info=True)
        self.audit("network_share_toggle", f"share_id={share_id} action={'enabled' if enabled else 'disabled'}")
        self.send_json({"share": share_json(_find(self, share_id), manager), "started": started})

    def delete(self, share_id: str) -> None:
        share = _find(self, share_id)
        manager = self.network_share_manager
        if manager is not None:
            try:
                manager.stop_share(share_id)
            except Exception:
                logger.warning("network share %s did not stop", share_id, exc_info=True)
        if not _share_service(self).delete(self.conn, share_id):
            raise ApiError(503, "unavailable", "not_saved")
        self.audit("network_share_delete", f"share_id={share_id} name={share.get('name') or ''}")
        self.send_json({"deleted": True, "id": share_id})


def path_json(row: dict[str, Any]) -> dict[str, Any]:
    from aird.db.user_mounts import ALL_USERS

    username = str(row.get("username") or "")
    return {
        "id": int(row["id"]),
        "everyone": username == ALL_USERS,
        "username": None if username == ALL_USERS else username,
        "hostPath": str(row.get("host_path") or ""),
        "mountName": str(row.get("mount_name") or ""),
        "writable": bool(row.get("writable")),
        "createdBy": str(row.get("created_by") or ""),
        "createdAt": stamp(row.get("created_at")),
    }


class PathsHandler(AdminJsonHandler):
    """GET /api/admin/paths; POST {hostPath, mountName, everyone, usernames, writable} assigns a folder."""

    def get(self) -> None:
        from aird.db.user_mounts import list_all_path_mounts

        conn = self.conn
        self.send_json({"paths": [path_json(row) for row in list_all_path_mounts(conn)], "users": usernames(conn)})

    def post(self) -> None:
        from aird.core.browse_paths import sanitize_mount_name
        from aird.db.user_mounts import ALL_USERS, delete_path_mount, insert_path_mount

        body = self.json_body()
        conn = self.conn
        host = text(body.get("hostPath"), FOLDER_MAX)
        if not host or not os.path.isabs(host):
            raise ApiError(400, "bad_request", "path_not_absolute")
        real = os.path.realpath(host)
        if not os.path.isdir(real):
            raise ApiError(400, "bad_request", "folder_missing")
        name = sanitize_mount_name(text(body.get("mountName"), 200))
        if not name:
            raise ApiError(400, "bad_request", "folder_name_invalid")
        writable = flag(body.get("writable", True))
        if flag(body.get("everyone")):
            targets = [ALL_USERS]
        else:
            raw = body.get("usernames") or []
            if not isinstance(raw, list) or not all(isinstance(item, str) for item in raw) or len(raw) > 1000:
                raise ApiError(400, "bad_request", "usernames_invalid")
            targets = list(dict.fromkeys(item.strip() for item in raw if item.strip()))
            if not targets:
                raise ApiError(400, "bad_request", "usernames_missing")
            known = set(usernames(conn))
            unknown = [item for item in targets if item not in known]
            if unknown:
                raise ApiError(400, "bad_request", "unknown_users")
        placeholders = ", ".join("?" for _ in targets)
        taken = [
            str(row[0])
            for row in conn.execute(
                f"SELECT username FROM user_path_mounts WHERE mount_name = ? AND username IN ({placeholders})",  # nosec B608
                (name, *targets),
            ).fetchall()
        ]
        if taken:
            raise ApiError(409, "conflict", "name_taken")
        made: list[int] = []
        for target in targets:
            mount_id = insert_path_mount(conn, username=target, host_path=real, mount_name=name, writable=writable, created_by=self.username)
            if mount_id is None:
                for done in made:
                    delete_path_mount(conn, done)
                raise ApiError(409, "conflict", "name_taken")
            made.append(mount_id)
        self.audit("user_path_mount_create", f"name={name} host={real} users={','.join(targets)}")
        self.send_json({"created": len(made), "mountName": name}, status=201)


class PathHandler(AdminJsonHandler):
    """DELETE /api/admin/paths/<id>."""

    def delete(self, mount_id: str) -> None:
        from aird.db.user_mounts import delete_path_mount

        if not delete_path_mount(self.conn, int(mount_id)):
            raise ApiError(404, "not_found", "path")
        self.audit("user_path_mount_delete", f"id={mount_id}")
        self.send_json({"deleted": True, "id": int(mount_id)})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/network-shares", SharesHandler),
        (rf"/api/admin/network-shares/({_SHARE_ID})", ShareHandler),
        (r"/api/admin/paths", PathsHandler),
        (r"/api/admin/paths/([0-9]{1,12})", PathHandler),
    ]
