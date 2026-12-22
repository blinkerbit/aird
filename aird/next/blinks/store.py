"""What Blinks does with its tables: post, list, view, delete, mute and expire.

Every read leaves out blinks past ``expires_at``, so an expired blink never
reaches a client, even before :func:`sweep` deletes it.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

from aird.next.blinks import audience as audience_mod
from aird.next.blinks import db, e2ee, media

logger = logging.getLogger(__name__)

LIFETIME_MS = 24 * 3600 * 1000
TEXT_MAX = 300
CAPTION_MAX = 200
BG_COUNT = 8
FONT_COUNT = 3
#: Live blinks one person may have at once.
MAX_LIVE = 50
KINDS = ("text", "photo", "video")
ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,40}$")
_CONTROL = re.compile(r"[\x00-\x09\x0b-\x1f\x7f]")
API = "/api/next/blinks"


class BlinkError(Exception):
    """Refused: answer with ``status`` and ``{"error": code, "detail": detail}``."""

    def __init__(self, status: int, code: str, detail: str = "") -> None:
        super().__init__(f"{code}: {detail}" if detail else code)
        self.status = status
        self.code = code
        self.detail = detail


@dataclass
class Change:
    """What a call did, for live updates: who should hear that blinks changed."""

    tell: set[str] = field(default_factory=set)


def now_ms() -> int:
    return int(time.time() * 1000)


def new_id() -> str:
    return secrets.token_urlsafe(16)


def _clean_text(raw: Any, limit: int, field_name: str, *, required: bool) -> str:
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise BlinkError(400, "bad_request", field_name)
    text = _CONTROL.sub("", raw.replace("\r\n", "\n").replace("\r", "\n")).strip()
    if required and not text:
        raise BlinkError(400, "bad_request", field_name)
    if len(text) > limit:
        raise BlinkError(400, "too_long", field_name)
    return text


def _sealed_or_text(raw: Any, limit: int, sealed_limit: int, field_name: str, *, required: bool) -> tuple[str, bool]:
    """A sealed field kept exactly as sent (flag on only), else the cleaned text. Second: whether it was sealed."""
    if isinstance(raw, str) and e2ee.on() and e2ee.is_sealed(raw.strip()):
        value = raw.strip()
        if len(value) > sealed_limit:
            raise BlinkError(400, "too_long", field_name)
        return value, True
    return _clean_text(raw, limit, field_name, required=required), False


def _whole(raw: Any, low: int, high: int, field_name: str) -> int:
    if raw in (None, ""):
        return 0
    try:
        value = int(str(raw))
    except (TypeError, ValueError):
        raise BlinkError(400, "bad_request", field_name) from None
    if not low <= value <= high:
        raise BlinkError(400, "bad_request", field_name)
    return value


def _index(raw: Any, count: int, field_name: str) -> int:
    if raw is None:
        return 0
    if isinstance(raw, bool) or not isinstance(raw, int) or not 0 <= raw < count:
        raise BlinkError(400, "bad_request", field_name)
    return raw


def _quota_on() -> bool:
    from aird.next import flags

    return flags.enabled("storage_quotas")


def _names(conn: sqlite3.Connection, usernames: Iterable[str]) -> dict[str, str]:
    from aird.db.users import display_names_for_usernames

    wanted = [u for u in dict.fromkeys(usernames) if u]
    if not wanted:
        return {}
    try:
        return display_names_for_usernames(conn, wanted)
    except sqlite3.Error:
        return {u: u for u in wanted}


def avatar_url(username: str) -> str:
    from urllib.parse import quote

    return f"/api/avatar/{quote(username, safe='')}"


def _person(conn: sqlite3.Connection, username: str) -> dict[str, str]:
    return {"username": username, "name": _names(conn, [username]).get(username, username), "avatarUrl": avatar_url(username)}


# ── Posting ─────────────────────────────────────────────────────────────────


def _live_count(conn: sqlite3.Connection, poster: str, now: int) -> int:
    row = conn.execute("SELECT COUNT(*) FROM next_blinks WHERE poster = ? AND expires_at > ?", (poster, now)).fetchone()
    return int(row[0]) if row else 0


def _resolve_audience(conn: sqlite3.Connection, poster: str, raw: Any) -> tuple[audience_mod.Choice, set[str]]:
    try:
        choice = audience_mod.load_default(conn, poster) if raw is None else audience_mod.parse(raw)
        return audience_mod.resolve(conn, poster, choice)
    except audience_mod.AudienceError as problem:
        raise BlinkError(400, "bad_audience", problem.field) from None


@dataclass
class _Target:
    """Where a new blink goes: its id, audience, and (end to end) the space's state."""

    blink_id: str
    choice: audience_mod.Choice
    reach: set[str]
    drafted: bool = False
    e2e: bool = False
    epoch: int = 0


def _target(conn: sqlite3.Connection, poster: str, raw_id: Any, audience_raw: Any, now: int) -> _Target:
    """A prepared id (flag on: its audience as fixed then), else a new id and the audience asked for."""
    if raw_id not in (None, "") and e2ee.on():
        found = e2ee.draft(conn, raw_id, poster, now)
        if found is None:
            raise BlinkError(404, "not_found", "id")
        try:
            choice = audience_mod.parse(found.audience)
        except audience_mod.AudienceError:
            choice = audience_mod.DEFAULT
        live, epoch = e2ee.is_e2e(conn, found.id)
        return _Target(blink_id=found.id, choice=choice, reach=set(found.reach), drafted=True, e2e=live, epoch=epoch)
    choice, reach = _resolve_audience(conn, poster, audience_raw)
    return _Target(blink_id=new_id(), choice=choice, reach=reach)


def _check_sealed(conn: sqlite3.Connection, target: _Target, values: dict[str, tuple[str, bool]]) -> int:
    """Sealed values go only into an end-to-end space; plain ones never do. Returns the epoch used (0 plain)."""
    sealed = [value for value, was_sealed in values.values() if was_sealed]
    if sealed and not target.e2e:
        raise BlinkError(409, "not_e2e", next(name for name, (_v, was) in values.items() if was))
    if not target.e2e:
        return 0
    from aird.next import keys

    try:
        e2ee.require_sealed(conn, target.blink_id, {name: value for name, (value, _was) in values.items()})
    except keys.PlainRejected as refused:
        raise BlinkError(422, "plain_rejected", ",".join(refused.fields)) from None
    epochs = {e2ee.sealed_epoch(value) for value in sealed}
    if any(not 1 <= epoch <= target.epoch for epoch in epochs) or len(epochs) > 1:
        raise BlinkError(400, "bad_request", "epoch")
    return epochs.pop() if epochs else target.epoch


def _insert(
    conn: sqlite3.Connection,
    *,
    blink_id: str,
    poster: str,
    kind: str,
    choice: audience_mod.Choice,
    reach: set[str],
    now: int,
    body: str = "",
    bg: int = 0,
    font: int = 0,
    caption: str = "",
    file: media.Stored | None = None,
    thumb: media.Stored | None = None,
    duration_ms: int = 0,
    width: int = 0,
    height: int = 0,
    media_type: str = "",
    e2e_epoch: int = 0,
    drafted: bool = False,
) -> sqlite3.Row:
    nbytes = (file.size if file else 0) + (thumb.size if thumb else 0)
    counted = 0
    if nbytes:
        from aird.db.quota import reserve_user_bytes

        if not reserve_user_bytes(conn, poster, nbytes, enforce=_quota_on()):
            raise BlinkError(413, "quota_exceeded")
        counted = nbytes
    try:
        with db.write(conn):
            if _live_count(conn, poster, now) >= MAX_LIVE:
                raise BlinkError(429, "too_many")
            if not e2e_epoch:
                width = (file.width if file and file.width else (thumb.width if thumb else 0)) or 0
                height = (file.height if file and file.height else (thumb.height if thumb else 0)) or 0
            stored_type = media_type or (file.content_type if file else "")
            conn.execute(
                "INSERT INTO next_blinks (id, poster, kind, body, bg, font, caption, media_rel, media_type, media_bytes,"
                " thumb_rel, thumb_bytes, width, height, duration_ms, quota_bytes, audience_json, created_at, expires_at,"
                " e2e_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    blink_id,
                    poster,
                    kind,
                    body,
                    bg,
                    font,
                    caption,
                    file.rel if file else "",
                    stored_type,
                    file.size if file else 0,
                    thumb.rel if thumb else "",
                    thumb.size if thumb else 0,
                    width,
                    height,
                    duration_ms,
                    counted,
                    json.dumps(choice.to_json(), separators=(",", ":")),
                    now,
                    now + LIFETIME_MS,
                    e2e_epoch,
                ),
            )
            conn.executemany(
                "INSERT OR IGNORE INTO next_blink_audience (blink_id, username) VALUES (?, ?)",
                [(blink_id, name) for name in sorted(reach)],
            )
            if drafted:
                e2ee.drop_draft(conn, blink_id)
    except BaseException:
        if counted:
            from aird.db.quota import update_user_used_bytes

            update_user_used_bytes(conn, poster, -counted)
        raise
    audience_mod.save_default(conn, poster, choice)
    row = conn.execute("SELECT * FROM next_blinks WHERE id = ?", (blink_id,)).fetchone()
    assert row is not None
    return row


def post_text(conn: sqlite3.Connection, poster: str, body: dict[str, Any]) -> tuple[dict[str, Any], Change]:
    """A text blink. With a prepared ``id`` (flag on), its audience is the one fixed then, and ``text`` may be sealed."""
    text = _sealed_or_text(body.get("text"), TEXT_MAX, e2ee.SEALED_TEXT_MAX, "text", required=True)
    bg = _index(body.get("bg"), BG_COUNT, "bg")
    font = _index(body.get("font"), FONT_COUNT, "font")
    now = now_ms()
    target = _target(conn, poster, body.get("id"), body.get("audience"), now)
    epoch = _check_sealed(conn, target, {e2ee.BODY_FIELD: text})
    if _live_count(conn, poster, now) >= MAX_LIVE:
        raise BlinkError(429, "too_many")
    row = _insert(conn, blink_id=target.blink_id, poster=poster, kind="text", choice=target.choice, reach=target.reach, now=now,
                  body=text[0], bg=bg, font=font, e2e_epoch=epoch, drafted=target.drafted)
    return blink_json(row, poster, seen=True, views=0), Change(tell=target.reach | {poster})


def readiness(conn: sqlite3.Connection, poster: str, body: dict[str, Any]) -> dict[str, Any]:
    """End to end (flag on): whether a blink to this audience would be end to end, and who hasn't turned encryption on.

    Read only (nothing is drafted); the composer asks it to say so before posting.
    """
    from aird.next import keys

    _choice, reach = _resolve_audience(conn, poster, body.get("audience"))
    waiting = sorted(name for name in reach | {poster} if not keys.is_on(conn, name))
    names = _names(conn, waiting)
    return {"ready": not waiting, "waiting": [{"username": name, "name": names.get(name) or name} for name in waiting]}


def prepare(conn: sqlite3.Connection, poster: str, body: dict[str, Any]) -> dict[str, Any]:
    """End to end (flag on): a blink id with its audience fixed now, and whether its space can be keyed."""
    choice, reach = _resolve_audience(conn, poster, body.get("audience"))
    now = now_ms()
    if _live_count(conn, poster, now) >= MAX_LIVE:
        raise BlinkError(429, "too_many")
    blink_id = new_id()
    with db.write(conn):
        e2ee.put_draft(conn, blink_id, poster, choice.to_json(), reach, now)
    audience_mod.save_default(conn, poster, choice)
    info = e2ee.space_info(conn, blink_id)
    return {"id": blink_id, "audience": choice.to_json(), "expiresAt": now + e2ee.DRAFT_MS, **info}


def post_media(
    conn: sqlite3.Connection,
    poster: str,
    *,
    kind: str,
    file_path: str | None,
    thumb_path: str | None,
    duration: Any,
    caption: Any,
    audience_raw: Any,
    blink_id_raw: Any = None,
    sealed_files: Any = None,
    media_type: Any = None,
    width: Any = None,
    height: Any = None,
    epoch: Any = None,
) -> tuple[dict[str, Any], Change]:
    """A photo or video blink from spooled uploads (the caller deletes its temp files).

    End to end (flag on, a prepared ``blink_id_raw`` whose space is end to end,
    ``sealed_files`` "1"): the files are the device's ciphertext, kept as sent;
    ``media_type``, ``width``, ``height`` and ``epoch`` say what they hold.
    """
    if kind not in ("photo", "video"):
        raise BlinkError(400, "bad_request", "kind")
    if not file_path:
        raise BlinkError(400, "bad_request", "file")
    text = _sealed_or_text(caption, CAPTION_MAX, e2ee.SEALED_CAPTION_MAX, "caption", required=False)
    sealed = str(sealed_files or "").strip() == "1" and e2ee.on()
    seconds = 0.0
    if kind == "video":
        try:
            seconds = float(duration)
        except (TypeError, ValueError):
            raise BlinkError(400, "bad_request", "duration") from None
        if seconds != seconds or seconds <= 0:
            raise BlinkError(400, "bad_request", "duration")
        if seconds > media.VIDEO_MAX_SECONDS:
            raise BlinkError(400, "too_long", "duration")
        if not thumb_path:
            raise BlinkError(400, "bad_request", "poster")
    now = now_ms()
    target = _target(conn, poster, blink_id_raw, audience_raw, now)
    if sealed and not target.e2e:
        raise BlinkError(409, "not_e2e", "file")
    if target.e2e and not sealed:
        raise BlinkError(422, "plain_rejected", "file")
    used = _check_sealed(conn, target, {e2ee.CAPTION_FIELD: text})
    plain_type = ""
    size = (0, 0)
    if sealed:
        plain_type = str(media_type or "").split(";")[0].strip().lower()
        if plain_type not in media.SEALED_TYPES[kind]:
            raise BlinkError(400, "bad_type", "mediaType")
        size = (_whole(width, 1, 20000, "width"), _whole(height, 1, 20000, "height"))
        file_epoch = _whole(epoch, 1, max(1, target.epoch), "epoch") or target.epoch
        if text[1] and file_epoch != used:
            raise BlinkError(400, "bad_request", "epoch")
        used = file_epoch
    if _live_count(conn, poster, now) >= MAX_LIVE:
        raise BlinkError(429, "too_many")
    blink_id = target.blink_id
    stored: list[media.Stored] = []
    try:
        if sealed:
            # The device cleaned and encrypted these (docs/e2ee-format.md §7.1): no Pillow, no reading.
            file = media.store_sealed(poster, file_path, blink_id, kind)
            stored.append(file)
            thumb = media.store_sealed(poster, thumb_path, blink_id, "poster") if thumb_path else None
            if thumb:
                stored.append(thumb)
        elif kind == "photo":
            file = media.store_photo(poster, file_path, blink_id)
            stored.append(file)
            thumb = None
        else:
            file = media.store_video(poster, file_path, blink_id, seconds)
            stored.append(file)
            thumb = media.store_thumb(poster, thumb_path or "", blink_id)
            stored.append(thumb)
        row = _insert(
            conn,
            blink_id=blink_id,
            poster=poster,
            kind=kind,
            choice=target.choice,
            reach=target.reach,
            now=now,
            caption=text[0],
            file=file,
            thumb=thumb,
            duration_ms=int(round(seconds * 1000)),
            width=size[0],
            height=size[1],
            media_type=plain_type,
            e2e_epoch=used if sealed else 0,
            drafted=target.drafted,
        )
    except media.MediaError as problem:
        for item in stored:
            media.remove(poster, item.rel)
        status = 413 if problem.code == "too_large" else 400
        raise BlinkError(status, problem.code, problem.field) from None
    except BaseException:
        for item in stored:
            media.remove(poster, item.rel)
        raise
    return blink_json(row, poster, seen=True, views=0), Change(tell=target.reach | {poster})


# ── Reading ─────────────────────────────────────────────────────────────────


def blink_json(row: sqlite3.Row, viewer: str, *, seen: bool, views: int | None = None) -> dict[str, Any]:
    kind = str(row["kind"])
    out: dict[str, Any] = {
        "id": row["id"],
        "by": row["poster"],
        "kind": kind,
        "createdAt": int(row["created_at"]),
        "expiresAt": int(row["expires_at"]),
        "seen": bool(seen),
    }
    if kind == "text":
        out.update(text=row["body"], bg=int(row["bg"]), font=int(row["font"]))
    else:
        out.update(
            caption=row["caption"],
            mediaUrl=f"{API}/media/{row['id']}",
            mediaType=row["media_type"],
            width=int(row["width"]),
            height=int(row["height"]),
        )
        if kind == "video":
            out.update(durationMs=int(row["duration_ms"]), thumbUrl=f"{API}/thumb/{row['id']}")
    if row["poster"] == viewer:
        out["views"] = int(views or 0)
        try:
            out["audience"] = json.loads(row["audience_json"] or "{}")
        except ValueError:
            out["audience"] = audience_mod.DEFAULT.to_json()
    return e2ee.mark(out, row)


def live_row(conn: sqlite3.Connection, blink_id: str, now: int | None = None) -> sqlite3.Row | None:
    if not ID_RE.match(blink_id or ""):
        return None
    return conn.execute(
        "SELECT * FROM next_blinks WHERE id = ? AND expires_at > ?", (blink_id, now_ms() if now is None else now)
    ).fetchone()


def may_see(conn: sqlite3.Connection, row: sqlite3.Row | None, viewer: str) -> bool:
    if row is None or not viewer:
        return False
    if row["poster"] == viewer:
        return True
    return (
        conn.execute(
            "SELECT 1 FROM next_blink_audience WHERE blink_id = ? AND username = ?", (row["id"], viewer)
        ).fetchone()
        is not None
    )


def muted_by(conn: sqlite3.Connection, viewer: str) -> set[str]:
    return {str(r[0]) for r in conn.execute("SELECT poster FROM next_blink_mutes WHERE viewer = ?", (viewer,)).fetchall()}


def ring_order(ring: dict[str, Any]) -> tuple[int, int, str]:
    """Unseen first, then seen, muted people last; newest first in each group."""
    group = 2 if ring.get("muted") else (0 if ring.get("unseen") else 1)
    return (group, -int(ring.get("latestAt") or 0), str(ring.get("username") or "").casefold())


def rings(conn: sqlite3.Connection, viewer: str) -> dict[str, Any]:
    """The ring strip: the viewer's own blinks, and everyone whose live blinks they may see."""
    now = now_ms()
    rows = conn.execute(
        """
        SELECT b.poster AS poster, COUNT(*) AS n, MAX(b.created_at) AS latest,
               SUM(CASE WHEN v.viewer IS NULL THEN 1 ELSE 0 END) AS unseen
        FROM next_blinks b
        JOIN next_blink_audience a ON a.blink_id = b.id AND a.username = ?
        LEFT JOIN next_blink_views v ON v.blink_id = b.id AND v.viewer = ?
        WHERE b.expires_at > ? AND b.poster != ?
        GROUP BY b.poster
        """,
        (viewer, viewer, now, viewer),
    ).fetchall()
    mine = conn.execute(
        """
        SELECT COUNT(*) AS n, MAX(created_at) AS latest,
               (SELECT COUNT(*) FROM next_blink_views v JOIN next_blinks b2 ON b2.id = v.blink_id
                WHERE b2.poster = ? AND b2.expires_at > ?) AS views
        FROM next_blinks WHERE poster = ? AND expires_at > ?
        """,
        (viewer, now, viewer, now),
    ).fetchone()
    muted = muted_by(conn, viewer)
    names = _names(conn, [str(r["poster"]) for r in rows] + [viewer])
    out = []
    for r in rows:
        poster = str(r["poster"])
        unseen = int(r["unseen"] or 0)
        out.append(
            {
                "username": poster,
                "name": names.get(poster, poster),
                "avatarUrl": avatar_url(poster),
                "count": int(r["n"]),
                "unseen": unseen,
                "seenAll": unseen == 0,
                "latestAt": int(r["latest"] or 0),
                "muted": poster in muted,
                "mine": False,
            }
        )
    out.sort(key=ring_order)
    me = None
    if mine is not None and int(mine["n"] or 0) > 0:
        me = {
            "username": viewer,
            "name": names.get(viewer, viewer),
            "avatarUrl": avatar_url(viewer),
            "count": int(mine["n"]),
            "unseen": 0,
            "seenAll": True,
            "latestAt": int(mine["latest"] or 0),
            "muted": False,
            "mine": True,
            "views": int(mine["views"] or 0),
        }
    digest = hashlib.sha1(json.dumps([me, out], sort_keys=True).encode("utf-8")).hexdigest()[:16]
    return {"me": me, "rings": out, "state": digest}


def list_of(conn: sqlite3.Connection, viewer: str, poster: str) -> dict[str, Any]:
    """*poster*'s live blinks that *viewer* may see, in the order posted."""
    now = now_ms()
    if viewer == poster:
        rows = conn.execute(
            """
            SELECT b.*, (SELECT COUNT(*) FROM next_blink_views v WHERE v.blink_id = b.id) AS views
            FROM next_blinks b WHERE b.poster = ? AND b.expires_at > ? ORDER BY b.created_at, b.id
            """,
            (poster, now),
        ).fetchall()
        blinks = [blink_json(r, viewer, seen=True, views=int(r["views"] or 0)) for r in rows]
        muted = False
    else:
        rows = conn.execute(
            """
            SELECT b.*, v.viewed_at AS seen_at
            FROM next_blinks b
            JOIN next_blink_audience a ON a.blink_id = b.id AND a.username = ?
            LEFT JOIN next_blink_views v ON v.blink_id = b.id AND v.viewer = ?
            WHERE b.poster = ? AND b.expires_at > ? ORDER BY b.created_at, b.id
            """,
            (viewer, viewer, poster, now),
        ).fetchall()
        blinks = [blink_json(r, viewer, seen=r["seen_at"] is not None) for r in rows]
        muted = poster in muted_by(conn, viewer)
    return {"person": {**_person(conn, poster), "muted": muted}, "blinks": blinks}


# ── Viewing, viewers ────────────────────────────────────────────────────────


def view(conn: sqlite3.Connection, viewer: str, blink_id: str) -> tuple[dict[str, Any], Change]:
    """Note that *viewer* saw a blink (once; the first time counts)."""
    row = live_row(conn, blink_id)
    if not may_see(conn, row, viewer):
        raise BlinkError(404, "not_found")
    assert row is not None
    if row["poster"] == viewer:
        return {"id": blink_id, "seen": True, "first": False}, Change()
    now = now_ms()
    cursor = conn.execute(
        "INSERT OR IGNORE INTO next_blink_views (blink_id, viewer, viewed_at) VALUES (?, ?, ?)", (blink_id, viewer, now)
    )
    first = cursor.rowcount == 1
    # The viewer's ring may turn grey; the poster's "Seen by" count moves.
    return {"id": blink_id, "seen": True, "first": first}, Change(tell={viewer, str(row["poster"])} if first else set())


def viewers(conn: sqlite3.Connection, username: str, blink_id: str) -> dict[str, Any]:
    """Who saw a blink, newest first. Only its poster may ask; anyone else gets 404."""
    row = live_row(conn, blink_id)
    if row is None or row["poster"] != username:
        raise BlinkError(404, "not_found")
    rows = conn.execute(
        "SELECT viewer, viewed_at FROM next_blink_views WHERE blink_id = ? ORDER BY viewed_at DESC, viewer", (blink_id,)
    ).fetchall()
    names = _names(conn, [str(r["viewer"]) for r in rows])
    people = [
        {"username": str(r["viewer"]), "name": names.get(str(r["viewer"]), str(r["viewer"])), "avatarUrl": avatar_url(str(r["viewer"])), "at": int(r["viewed_at"])}
        for r in rows
    ]
    return {"id": blink_id, "count": len(people), "viewers": people}


# ── Deleting, expiring ──────────────────────────────────────────────────────


def _audience_of(conn: sqlite3.Connection, blink_id: str) -> set[str]:
    return {str(r[0]) for r in conn.execute("SELECT username FROM next_blink_audience WHERE blink_id = ?", (blink_id,)).fetchall()}


def _drop(conn: sqlite3.Connection, row: sqlite3.Row) -> set[str]:
    """Delete one blink: rows, files and the quota bytes it held. Returns who could see it."""
    blink_id = str(row["id"])
    poster = str(row["poster"])
    with db.write(conn):
        reach = _audience_of(conn, blink_id)
        gone = conn.execute("DELETE FROM next_blinks WHERE id = ?", (blink_id,)).rowcount
        conn.execute("DELETE FROM next_blink_audience WHERE blink_id = ?", (blink_id,))
        conn.execute("DELETE FROM next_blink_views WHERE blink_id = ?", (blink_id,))
    if not gone:
        return set()
    for rel in (str(row["media_rel"] or ""), str(row["thumb_rel"] or "")):
        try:
            media.remove(poster, rel)
        except OSError:
            logger.warning("blinks: could not delete %s of %s", rel, poster, exc_info=True)
    counted = int(row["quota_bytes"] or 0)
    if counted > 0:
        from aird.db.quota import update_user_used_bytes

        update_user_used_bytes(conn, poster, -counted)
    e2ee.forget(conn, blink_id)
    return reach | {poster}


def delete(conn: sqlite3.Connection, username: str, blink_id: str) -> tuple[dict[str, Any], Change]:
    """The poster deletes a blink early. Anyone else gets 404."""
    row = live_row(conn, blink_id)
    if row is None or row["poster"] != username:
        raise BlinkError(404, "not_found")
    tell = _drop(conn, row)
    return {"id": blink_id, "deleted": bool(tell)}, Change(tell=tell)


def sweep(conn: sqlite3.Connection | None = None, *, now: int | None = None, batch: int = 200) -> int:
    """Delete blinks older than 24 hours (files, viewers, quota bytes), and tell their audiences."""
    from aird.next.blinks import live

    own = conn is None
    conn = conn or db.connect()
    done = 0
    try:
        db.ensure_schema(conn)
        cutoff = now_ms() if now is None else now
        while True:
            rows = conn.execute(
                "SELECT * FROM next_blinks WHERE expires_at <= ? ORDER BY expires_at LIMIT ?", (cutoff, batch)
            ).fetchall()
            if not rows:
                break
            tell: set[str] = set()
            for row in rows:
                tell |= _drop(conn, row)
                done += 1
            live.announce(tell)
            if len(rows) < batch:
                break
        with db.write(conn):
            gone = e2ee.old_drafts(conn, cutoff)
        for blink_id in gone:
            e2ee.forget(conn, blink_id)
    finally:
        if own:
            conn.close()
    if done:
        logger.info("blinks: %d expired", done)
    return done


# ── Muting ──────────────────────────────────────────────────────────────────


def mute(conn: sqlite3.Connection, viewer: str, target: Any, muted: Any) -> tuple[dict[str, Any], Change]:
    if not isinstance(target, str) or not target.strip():
        raise BlinkError(400, "bad_request", "username")
    if not isinstance(muted, bool):
        raise BlinkError(400, "bad_request", "muted")
    found = audience_mod.canonical_users(conn, [target.strip()]).get(target.strip())
    if not found:
        raise BlinkError(404, "not_found")
    if found == viewer:
        raise BlinkError(400, "bad_request", "username")
    if muted:
        conn.execute(
            "INSERT OR IGNORE INTO next_blink_mutes (viewer, poster, created_at) VALUES (?, ?, ?)", (viewer, found, now_ms())
        )
    else:
        conn.execute("DELETE FROM next_blink_mutes WHERE viewer = ? AND poster = ?", (viewer, found))
    return {"username": found, "muted": muted}, Change(tell={viewer})


def muted_list(conn: sqlite3.Connection, viewer: str) -> dict[str, Any]:
    return {"usernames": sorted(muted_by(conn, viewer), key=str.casefold)}


# ── The audience default ────────────────────────────────────────────────────


def audience_info(conn: sqlite3.Connection, username: str) -> dict[str, Any]:
    """The poster's default choice, the people they chat with and their own tags, for the composer."""
    choice = audience_mod.load_default(conn, username)
    peers = sorted(audience_mod.chat_peers(username), key=str.casefold)
    names = _names(conn, peers)
    return {
        "audience": choice.to_json(),
        "chats": [{"username": p, "name": names.get(p, p), "avatarUrl": avatar_url(p)} for p in peers],
        "tags": [
            {"id": t["id"], "name": t["name"], "count": len(t["members"]), **e2ee.tag_name(conn, t["id"], username, t["name"])}
            for t in audience_mod.own_tags(conn, username)
        ],
    }


def set_audience(conn: sqlite3.Connection, username: str, raw: Any) -> dict[str, Any]:
    choice, _reach = _resolve_audience(conn, username, raw)
    audience_mod.save_default(conn, username, choice)
    return {"audience": choice.to_json()}
