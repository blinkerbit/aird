"""What the ``file`` reference kind (``~/q3-report``) asks Files: find a file, look at one, point a reference at it again.

``GET /api/next/files/find?q=&limit=``
    The person's own files (their tree and the folders mounted in it, cloud
    folders included) whose names hold every word of *q*, best first: the
    exact name, then names starting with it, then the rest, newest first
    within each. An empty *q* is the most recently changed files. →
    ``{files: [{path, name, size, modified, folder}], partial}``. It walks the
    folders within a budget (:data:`MAX_VISITED` entries, :data:`BUDGET_S`
    seconds), never into hidden ones (``.aird-*``, dot folders) or links;
    ``partial`` says it stopped early. Files someone else's tag lets the
    person open are theirs, not the person's, so they aren't offered.
``GET /api/next/files/stat?path=``
    ``{path, name, size, modified, folder}`` for the peek, with the same checks
    as reading the file (``resolve_handler_rel``, then ABAC ``file.read``); 404
    when it isn't there.
``POST /api/next/files/relink`` ``{name, path}``
    "Find by name": a reference whose file was renamed or moved outside Aird
    (so it reads "Moved or deleted") points at *path* from now on. Only the
    reference's owner may, and only at a file of their own. → ``{name, path, title}``.

Signed-in people with the Files plugin. ``modified`` is milliseconds.
"""

from __future__ import annotations

import asyncio
import heapq
import os
import stat as stat_mod
import time
from collections import deque
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.core.user_storage import VAULT_REFUSED, is_vault_rel, vault_refused_body

#: Entries looked at per search at most, and for how long.
MAX_VISITED = 40_000
BUDGET_S = 0.6
MAX_LIMIT = 50
DEFAULT_LIMIT = 20
QUERY_MAX = 120


def _hidden(name: str) -> bool:
    return name.startswith(".")


def _roots(home: str, mounts: list[dict[str, Any]]) -> list[tuple[str, str]]:
    """(browse prefix, folder on disk) to walk: the person's tree, then each mount."""
    roots = [("", os.path.abspath(home))]
    for mount in mounts:
        name = str(mount.get("mount_name") or "")
        host = str(mount.get("host_path") or "")
        if name and host and not _hidden(name):
            roots.append((name, os.path.abspath(host)))
    return roots


def _rank(name: str, query: str) -> int:
    lower = name.lower()
    stem = os.path.splitext(lower)[0]
    if lower == query or stem == query:
        return 0
    if lower.startswith(query):
        return 1
    return 2


def find_files(home: str, mounts: list[dict[str, Any]], query: str, limit: int, *, budget_s: float = BUDGET_S,
               max_visited: int = MAX_VISITED) -> dict[str, Any]:
    """The walk behind ``/api/next/files/find`` (see the module docstring). Runs off the IO loop."""
    words = [word for word in query.lower().split() if word]
    whole = " ".join(words)
    deadline = time.monotonic() + budget_s
    visited = 0
    partial = False
    # Best first: (rank, -modified, path) — a heap of the `limit` best kept as negatives.
    best: list[tuple[Any, ...]] = []
    top_level_mounts = {name for name, _host in _roots(home, mounts) if name}
    for prefix, root in _roots(home, mounts):
        queue: deque[tuple[str, str]] = deque([(prefix, root)])
        while queue:
            rel_dir, folder = queue.popleft()
            try:
                with os.scandir(folder) as found:
                    entries = list(found)
            except OSError:
                continue
            for entry in entries:
                visited += 1
                if visited > max_visited or time.monotonic() > deadline:
                    partial = True
                    break
                name = entry.name
                if _hidden(name):
                    continue
                rel = f"{rel_dir}/{name}" if rel_dir else name
                if not prefix and not rel_dir and name in top_level_mounts:
                    continue  # a mount shown over a folder of the same name: walked as the mount
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat_mod.S_ISLNK(info.st_mode):
                    continue
                if stat_mod.S_ISDIR(info.st_mode):
                    queue.append((rel, entry.path))
                    continue
                if not stat_mod.S_ISREG(info.st_mode):
                    continue
                lower = name.lower()
                if words and not all(word in lower for word in words):
                    continue
                modified = int(info.st_mtime * 1000)
                rank = _rank(name, whole) if words else 0
                item = (-rank, modified, rel, name, int(info.st_size))
                if len(best) < limit:
                    heapq.heappush(best, item)
                elif item > best[0]:
                    heapq.heapreplace(best, item)
            if partial:
                break
        if partial:
            break
    ordered = sorted(best, reverse=True)
    files = [
        {"path": rel, "name": name, "size": size, "modified": modified, "folder": os.path.dirname(rel)}
        for _rank_, modified, rel, name, size in ordered
    ]
    return {"files": files, "partial": partial}


def _limit(raw: str) -> int:
    try:
        value = int(raw or DEFAULT_LIMIT)
    except ValueError:
        raise ApiError(400, "bad_request", "limit") from None
    return max(1, min(MAX_LIMIT, value))


class _FilesHandler(NextJsonHandler):
    plugin = "files"

    def _home_and_mounts(self) -> tuple[str, list[dict[str, Any]]]:
        from aird.core.browse_paths import mounts_for_username
        from aird.handlers.base_handler import get_user_root

        return get_user_root(self), mounts_for_username(self.db_conn, self.username)

    def _readable(self, rel: str, size: int = 0) -> bool:
        decision = self.check_access("file.read", resource_path=rel, resource_size=size)
        return decision is None or not decision.is_deny

    def _own_file(self, rel: str) -> tuple[str, os.stat_result]:
        """The person's own file at browse path *rel* (never ``@owner/…``), or 404."""
        from aird.core.security import is_within_root
        from aird.handlers.base_handler import resolve_handler_rel

        clean = (rel or "").replace("\\", "/").strip("/")
        if not clean or len(clean) > 4096 or clean.startswith("@") or ".." in clean.split("/"):
            raise ApiError(404, "not_found")
        if is_vault_rel(clean):
            # Encrypted storage files are never references: the server can't read their names or content.
            raise ApiError(403, VAULT_REFUSED, vault_refused_body(VAULT_REFUSED)["detail"], extra={"feature": "refs"})
        abspath, confine = resolve_handler_rel(self, clean)
        if not abspath or not confine or not is_within_root(abspath, confine):
            raise ApiError(404, "not_found")
        try:
            info = os.stat(abspath)
        except OSError:
            raise ApiError(404, "not_found") from None
        if not stat_mod.S_ISREG(info.st_mode) or not self._readable(clean, info.st_size):
            raise ApiError(404, "not_found")
        return abspath, info


class FindHandler(_FilesHandler):
    async def get(self) -> None:
        query = (self.get_query_argument("q", "") or "").strip()[:QUERY_MAX]
        limit = _limit(self.get_query_argument("limit", ""))
        home, mounts = self._home_and_mounts()
        found = await asyncio.to_thread(find_files, home, mounts, query, min(MAX_LIMIT, limit * 2), budget_s=BUDGET_S)
        files = [item for item in found["files"] if self._readable(item["path"], item["size"])][:limit]
        self.send_json({"files": files, "partial": found["partial"]})


class StatHandler(_FilesHandler):
    def get(self) -> None:
        rel = (self.get_query_argument("path", "") or "").strip("/")
        _abspath, info = self._own_file(rel)
        self.send_json({
            "path": rel,
            "name": os.path.basename(rel),
            "size": int(info.st_size),
            "modified": int(info.st_mtime * 1000),
            "folder": os.path.dirname(rel),
        })


class RelinkHandler(_FilesHandler):
    def post(self) -> None:
        body = self.json_body()
        name, path = body.get("name"), body.get("path")
        if not isinstance(name, str) or not name or len(name) > 80:
            raise ApiError(400, "bad_request", "name")
        if not isinstance(path, str) or not path.strip("/"):
            raise ApiError(400, "bad_request", "path")
        rel = path.replace("\\", "/").strip("/")
        self._own_file(rel)
        owner = self.username
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
        if conn is None:
            raise ApiError(503, "unavailable", "database")
        try:
            from aird.next.files.hooks import _tell
            from aird.next.refs import registry

            row = registry.lookup(conn, "file", name)
            if row is None or str(row["owner"]) != owner:
                raise ApiError(404, "not_found")
            old = str(row["target_id"])
            if old != rel:
                registry.rename_target(conn, "file", old, rel, owner=owner)
            title = os.path.basename(rel)
            registry.retitle(conn, "file", rel, title, owner=owner)
            _tell(conn, owner, rel)
        finally:
            conn.close()
        self.send_json({"name": name, "path": rel, "title": title})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/files/find", FindHandler),
        (r"/api/next/files/stat", StatHandler),
        (r"/api/next/files/relink", RelinkHandler),
    ]
