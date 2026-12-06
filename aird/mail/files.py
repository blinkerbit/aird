"""Files, chat copies, and share copies for one mailbox."""

from __future__ import annotations

import os
from datetime import datetime, timezone

import aird.constants as constants_module
from aird.core.security import sanitize_username_for_folder
from aird.core.user_storage import USER_CHATS_DIRNAME, USER_DATA_DIRNAME, USER_SHARES_DIRNAME
from aird.mail.address import mailbox_address

_SKIP_DIRS = {".git", "__pycache__", "node_modules"}
_LIMIT = 1000


def size_label(size: int) -> str:
    value = float(size)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            if unit == "B":
                return f"{int(value)} B"
            return f"{value:.1f} {unit}"
        value /= 1024
    return f"{size} B"


def _walk(root: str, source: str, prefix: str, rows: list[dict]) -> None:
    if not root or not os.path.isdir(root) or len(rows) >= _LIMIT:
        return
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = [name for name in dirnames if name not in _SKIP_DIRS and not name.startswith(".")]
        for filename in filenames:
            if filename.startswith(".") or len(rows) >= _LIMIT:
                continue
            abspath = os.path.join(dirpath, filename)
            try:
                stat = os.stat(abspath)
            except OSError:
                continue
            rel = os.path.relpath(abspath, root).replace("\\", "/")
            browse = f"{prefix}/{rel}" if prefix else rel
            rows.append(
                {
                    "name": filename,
                    "path": browse,
                    "source": source,
                    "size": int(stat.st_size),
                    "size_label": size_label(int(stat.st_size)),
                    "mtime": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
                    "subject": "",
                }
            )


def _roots(username: str) -> tuple[str, str] | None:
    root = constants_module.ROOT_DIR
    if not constants_module.MULTI_USER:
        return root, root
    safe = sanitize_username_for_folder(username)
    if not safe:
        return None
    home = os.path.join(root, safe)
    if not os.path.isdir(home):
        return None
    return home, os.path.join(home, USER_DATA_DIRNAME)


def list_local_files(username: str) -> list[dict]:
    found = _roots(username)
    if found is None:
        return []
    home, data = found
    rows: list[dict] = []
    _walk(data, "files", "", rows)
    _walk(os.path.join(home, USER_SHARES_DIRNAME), "shares", USER_SHARES_DIRNAME, rows)
    _walk(os.path.join(home, USER_CHATS_DIRNAME), "chat", USER_CHATS_DIRNAME, rows)
    address = mailbox_address(username) or ""
    for row in rows:
        row["owner"] = username
        row["address"] = address
    rows.sort(key=lambda item: item["mtime"], reverse=True)
    return rows


def browse_href(owner: str, path: str, viewer: str, is_admin: bool) -> str:
    clean = (path or "").lstrip("/")
    if not clean:
        return ""
    if viewer == owner:
        return "/files/" + clean
    if is_admin:
        return f"/files/@{owner}/{clean}"
    return ""
