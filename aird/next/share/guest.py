"""The guest pages of the new web app: ``/shared/<id>``, ``/shared/<id>/verify`` and ``/p2p?room=``.

The old handlers keep their URLs (``/shared`` is reserved, and old routes win)
and call these first:

* ``SharedListHandler.get`` -> :func:`serve_list`
* ``TokenVerificationHandler.get`` -> :func:`serve_verify`
* ``P2PTransferHandler`` for people who are not signed in -> :func:`serve_p2p`

Each returns True when it answered. It answers when :func:`wanted` says so:
``next_shell`` is on, the build has the guest entry (``public-share``), no
``?ui=old``, and the Share section is on for the viewer (signed in: their own
switch; guests: the section's default). Otherwise the old page stays.

A share's page keeps what clients rely on: the same status codes and redirects,
and ``<script id="files-json">`` (the file paths, first in the page), which
aird-cli reads. ``<script id="share-json">`` carries what the guest app shows.
"""

from __future__ import annotations

import html
import json
import logging
import os
from typing import Any
from urllib.parse import quote

logger = logging.getLogger(__name__)

ENTRY = "share"
SECTION = "share"
THEMES = frozenset({"light", "dark", "neon", "neonlight", "midnight", "nord", "dracula", "cyberpunk", "retro", "autumn"})
#: Files listed for browsers without JavaScript.
NOSCRIPT_FILES = 500
NOSCRIPT = "This page needs JavaScript to list the files. Turn it on, or download them below."


# --------------------------------------------------------------------------- gate


def _build() -> Any:
    from aird.next import shell

    return shell.current_build()


def viewer(handler: Any) -> str:
    """The signed-in person's username, or '' for a guest."""
    from aird.next import shell

    try:
        return shell._username(handler) if handler.current_user else ""
    except Exception:
        return ""


def wanted(handler: Any) -> bool:
    """Whether this request gets the new guest page (see the module docstring)."""
    from aird.next import flags, shell

    if handler.request.method != "GET" or handler.get_query_argument("ui", "") == "old":
        return False
    if not flags.enabled(flags.NEXT_SHELL):
        return False
    build = _build()
    if build is None or build.public_entry(ENTRY) is None:
        return False
    conn = getattr(handler, "db_conn", None)
    username = viewer(handler)
    if username:
        section = build.section(SECTION)
        return section is not None and shell.section_on(section, username, conn)
    try:
        return shell.policies(conn).get(SECTION, {}).get("default") == shell.MODE_NEW
    except Exception:
        logger.debug("share guest: policy lookup failed", exc_info=True)
        return False


def _guarded(handler: Any, serve: Any, *args: Any) -> bool:
    if handler._finished:
        return True
    try:
        if not wanted(handler):
            return False
        serve(handler, *args)
        return True
    except Exception:
        logger.exception("share guest page failed on %s; the old page answers", handler.request.path)
        if handler._finished:
            return True
        handler.clear()
        return False


def serve_list(handler: Any, sid: str) -> bool:
    """``/shared/<sid>``: the share's page. True when this answered."""
    return _guarded(handler, _serve_list, sid)


def serve_verify(handler: Any, sid: str) -> bool:
    """``/shared/<sid>/verify``: the access-code page. True when this answered."""
    return _guarded(handler, _serve_verify, sid)


def serve_p2p(handler: Any, room_id: str | None) -> bool:
    """``/p2p`` for someone not signed in. True when this answered."""
    return _guarded(handler, _serve_p2p, room_id)


# --------------------------------------------------------------------------- page


def _theme(handler: Any) -> str:
    value = handler.get_cookie("aird_theme") or ""
    return value if value in THEMES else ""


def _json_block(element_id: str, data: Any) -> str:
    # "</" can't end the block early; the JSON parser reads "<\/" as "</".
    text = json.dumps(data, separators=(",", ":"), ensure_ascii=False).replace("</", "<\\/")
    return f'<script id="{element_id}" type="application/json">{text}</script>'


def _page(handler: Any, status: int, title: str, attrs: dict[str, str], *, blocks: str = "", noscript: str = "") -> None:
    from aird.next.core.assets import public_entry_tags

    handler.set_status(status)
    handler.set_header("Content-Type", "text/html; charset=utf-8")
    handler.set_header("Cache-Control", "no-store")
    # The URL may carry a room id or lead to an access code; never leak it in a Referer.
    handler.set_header("Referrer-Policy", "no-referrer")
    handler.set_header("X-Robots-Tag", "noindex, nofollow")
    handler._set_csp_header()
    handler.xsrf_token  # noqa: B018 - sets the _xsrf cookie the guest app sends back
    try:
        assets = str(public_entry_tags(handler, ENTRY))
    except Exception:
        logger.exception("share guest: asset helper failed")
        assets = ""
    theme = _theme(handler)
    root = f' data-theme="{theme}"' if theme else ""
    data = "".join(f' data-{key}="{html.escape(value, quote=True)}"' for key, value in attrs.items())
    handler.finish(
        f'<!doctype html><html lang="en"{root}><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">'
        f"<title>{html.escape(title)}</title>{assets}</head>"
        f'<body><div id="app" data-section="share"{data}></div>{blocks}'
        f"<noscript>{noscript or html.escape(NOSCRIPT)}</noscript></body></html>"
    )


def _view(handler: Any, status: int, view: str, sid: str, title: str) -> None:
    _page(handler, status, title, {"view": view, "share": sid})


# -------------------------------------------------------------------------- shares


def _share(handler: Any, sid: str) -> dict[str, Any] | None:
    service = handler.get_service("share_service")
    return service.get_share(handler.db_conn, sid) if service is not None else None


def _expired(handler: Any, share: dict[str, Any]) -> bool:
    service = handler.get_service("share_service")
    if service is not None:
        return bool(service.is_expired(share.get("expiry_date")))
    from aird.db.shares import is_share_expired

    return bool(is_share_expired(str(share.get("expiry_date") or "")))


def _access(handler: Any, share: dict[str, Any], sid: str) -> tuple[bool, bool, Any]:
    from aird.handlers.share_handlers import _check_share_access

    # The signed-in login counts, so a Bearer sign-in (aird-cli --token) works too.
    return _check_share_access(
        share, sid, handler.request, handler.get_cookie, handler.get_secure_cookie, viewer(handler) or None
    )


def file_entries(handler: Any, share: dict[str, Any], paths: list[str]) -> list[dict[str, Any]]:
    """Each shared path with its size and change time (None when the file is gone)."""
    from aird.core.browse_paths import mounts_for_share_creator, resolve_rel
    from aird.core.security import is_within_root
    from aird.core.share_root import filesystem_root_for_share

    root = filesystem_root_for_share(share)
    mounts = mounts_for_share_creator(handler.db_conn, share)
    out = []
    for path in paths:
        entry: dict[str, Any] = {"path": path, "size": None, "modified": None}
        try:
            full, confine = resolve_rel(root, path, mounts)
            if full and confine and is_within_root(full, confine):
                found = os.stat(full)
                if os.path.isfile(full):
                    entry["size"] = int(found.st_size)
                    entry["modified"] = int(found.st_mtime)
        except (OSError, ValueError):
            pass
        out.append(entry)
    return out


def share_data(handler: Any, share: dict[str, Any], sid: str, paths: list[str]) -> dict[str, Any]:
    """What the guest app shows about a share it may open."""
    from aird.core.share_root import creator_folder_username_from_share_field
    from aird.handlers.share_handlers import _is_user_allowed_for_modify

    username = viewer(handler)
    can_edit, _ = _is_user_allowed_for_modify(share, handler.get_secure_cookie, username or None)
    kind = str(share.get("share_type") or "static")
    data: dict[str, Any] = {
        "v": 1,
        "id": sid,
        "kind": kind if kind in ("static", "dynamic", "tag") else "static",
        "tag": str(share.get("tag_name") or "") if kind == "tag" else "",
        "expires": str(share.get("expiry_date") or ""),
        "canEdit": bool(can_edit),
        "signedIn": bool(username),
        "owner": "",
        "files": file_entries(handler, share, paths),
    }
    if username:
        # Signed-in people see who shared it; guests don't learn usernames.
        data["owner"] = creator_folder_username_from_share_field(share.get("created_by")) or ""
    return data


def _noscript_links(sid: str, paths: list[str]) -> str:
    base = f"/shared/{quote(sid, safe='')}/file/"
    items = "".join(
        f'<li><a href="{html.escape(base + quote(path, safe="/"), quote=True)}?download=1">{html.escape(path)}</a></li>'
        for path in paths[:NOSCRIPT_FILES]
    )
    more = "<p>…</p>" if len(paths) > NOSCRIPT_FILES else ""
    return f"<p>{html.escape(NOSCRIPT)}</p><ul>{items}</ul>{more}"


def _serve_list(handler: Any, sid: str) -> None:
    from aird.handlers.share_handlers import _get_share_file_list

    share = _share(handler, sid)
    if not share:
        _view(handler, 404, "missing", sid, "Link not found - Aird")
        return
    if _expired(handler, share):
        _view(handler, 410, "expired", sid, "Link expired - Aird")
        return
    allowed, to_verify, refused = _access(handler, share, sid)
    if not allowed:
        if to_verify:
            handler.redirect(f"/shared/{quote(sid, safe='')}/verify")
            return
        status = int(refused[0]) if refused else 403
        # Named people only: a guest can sign in; someone signed in is not on the list.
        _view(handler, status, "refused" if viewer(handler) else "people", sid, "Not shared with you - Aird")
        return
    paths = [str(path) for path in _get_share_file_list(share, handler.db_conn)]
    blocks = _json_block("files-json", paths) + _json_block("share-json", share_data(handler, share, sid, paths))
    _page(handler, 200, "Shared files - Aird", {"view": "list", "share": sid}, blocks=blocks, noscript=_noscript_links(sid, paths))


def _serve_verify(handler: Any, sid: str) -> None:
    share = _share(handler, sid)
    if not share:
        _view(handler, 404, "missing", sid, "Link not found - Aird")
        return
    if _expired(handler, share):
        _view(handler, 410, "expired", sid, "Link expired - Aird")
        return
    if not share.get("secret_token") or _access(handler, share, sid)[0]:
        handler.redirect(f"/shared/{quote(sid, safe='')}")
        return
    _view(handler, 200, "verify", sid, "Enter the access code - Aird")


def _serve_p2p(handler: Any, room_id: str | None) -> None:
    from aird.next.share.p2p import room_join_error

    attrs = {"view": "p2p"}
    if room_id:
        attrs["room"] = room_id
        error = room_join_error(room_id)
        if error:
            attrs["error"] = error
    title = "Receive files - Aird" if room_id else "Send files - Aird"
    _page(handler, 200, title, attrs)
