"""HTTP for Blinks. The contract is in ``docs/blinks-notifications-api.md`` (Blinks).

``GET  /api/next/blinks/rings``             the ring strip: your own, then everyone you may see
``GET  /api/next/blinks/list?by=<user>``    one person's live blinks, in the order posted
``POST /api/next/blinks/text``              ``{text, bg, font, audience?}``: a text blink
``POST /api/next/blinks/media``             multipart: ``kind``, ``file``, ``poster``, ``duration``,
                                            ``caption``, ``audience``: a photo or video blink
``POST /api/next/blinks/view``              ``{id}``: you saw it (recorded once)
``GET  /api/next/blinks/viewers?id=<id>``   who saw your blink (the poster only)
``POST /api/next/blinks/delete``            ``{id}``: delete your blink early
``POST /api/next/blinks/mute``              ``{username, muted}``
``GET  /api/next/blinks/muted``             whose blinks you muted
``GET  /api/next/blinks/audience``          your default audience, the people you chat with, your tags
``POST /api/next/blinks/audience``          ``{audience}``: change the default without posting
``GET  /api/next/blinks/media/<id>``        the photo or video (Range for video)
``GET  /api/next/blinks/thumb/<id>``        a video's poster frame
``POST /api/next/blinks/prepare``           ``{audience?}``: end to end only (the ``e2ee`` flag): a blink
                                            id with its audience fixed now, ``{id, space, ready, waiting}``
``POST /api/next/blinks/ready``             ``{audience?}``: end to end only: whether a blink to it would be
                                            end to end, ``{ready, waiting:[{username, name}]}`` (nothing drafted)

Everything needs the ``blinks`` flag (404 ``disabled``) and plugin (403). Media
and blinks someone may not see answer 404 ``not_found``, as if they weren't there.

End to end (docs/build-notes/e2ee-built-G.md "Blinks"): ``text`` and ``media`` also take the
prepared ``id``; then ``text``/``caption`` may be sealed and ``media`` takes
``e2e=1`` with encrypted ``file``/``poster`` plus ``mediaType``, ``width``,
``height`` and ``epoch``. Such files are served as ``application/octet-stream``.
The Android app before end to end gets ``"e2e": "required-app-update"`` on them.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
from collections.abc import Callable
from typing import Any

import tornado.iostream
import tornado.web

from aird.next.blinks import FLAG, PLUGIN, db, e2ee, live, media, store, upload
from aird.next.blinks.audience import canonical_users
from aird.next.core.http import ApiError, NextJsonHandler

logger = logging.getLogger(__name__)

#: A video, its poster frame and the form around them.
MEDIA_REQUEST_MAX = media.VIDEO_MAX_BYTES + media.THUMB_MAX_BYTES + 1024 * 1024
CHUNK = 256 * 1024
_SUFFIX_RANGE = re.compile(r"^bytes=(\d+)-\d*$", re.IGNORECASE)


class _BlinksHandler(NextJsonHandler):
    flag = FLAG
    plugin = PLUGIN
    max_body_bytes = 64 * 1024

    def run(self, work: Callable[[Any], tuple[Any, store.Change] | Any], *, changes: bool = False) -> None:
        with db.session() as conn:
            try:
                result = work(conn)
            except store.BlinkError as problem:
                raise ApiError(problem.status, problem.code, problem.detail) from None
        if changes:
            reply, change = result
            live.announce(change.tell)
        else:
            reply = result
        self.send_json(e2ee.for_app(reply, self.request.headers.get("User-Agent")))

    def blink_id(self, value: Any) -> str:
        if not isinstance(value, str) or not store.ID_RE.match(value):
            raise ApiError(400, "bad_request", "id")
        return value


class RingsHandler(_BlinksHandler):
    def get(self) -> None:
        self.run(lambda conn: store.rings(conn, self.username))


class ListHandler(_BlinksHandler):
    def get(self) -> None:
        wanted = self.get_query_argument("by", "").strip()
        if not wanted or len(wanted) > 200:
            raise ApiError(400, "bad_request", "by")
        me = self.username

        def work(conn: Any) -> dict[str, Any]:
            poster = me if wanted == me else canonical_users(conn, [wanted]).get(wanted)
            if not poster:
                raise store.BlinkError(404, "not_found")
            return store.list_of(conn, me, poster)

        self.run(work)


class TextHandler(_BlinksHandler):
    def post(self) -> None:
        body = self.json_body()
        me = self.username

        def work(conn: Any) -> tuple[dict[str, Any], store.Change]:
            blink, change = store.post_text(conn, me, body)
            return {"blink": blink}, change

        self.run(work, changes=True)


class PrepareHandler(_BlinksHandler):
    """End to end only: 404 ``disabled`` while the ``e2ee`` flag is off."""

    def post(self) -> None:
        if not e2ee.on():
            raise ApiError(404, "disabled")
        body = self.json_body()
        me = self.username
        self.run(lambda conn: store.prepare(conn, me, body))


class ReadyHandler(_BlinksHandler):
    """``POST /api/next/blinks/ready {audience?}``: ``{ready, waiting:[{username, name}]}`` (404 ``disabled`` with the flag off)."""

    def post(self) -> None:
        if not e2ee.on():
            raise ApiError(404, "disabled")
        body = self.json_body()
        me = self.username
        self.run(lambda conn: store.readiness(conn, me, body))


class ViewHandler(_BlinksHandler):
    def post(self) -> None:
        blink_id = self.blink_id(self.json_body().get("id"))
        self.run(lambda conn: store.view(conn, self.username, blink_id), changes=True)


class ViewersHandler(_BlinksHandler):
    def get(self) -> None:
        blink_id = self.blink_id(self.get_query_argument("id", ""))
        self.run(lambda conn: store.viewers(conn, self.username, blink_id))


class DeleteHandler(_BlinksHandler):
    def post(self) -> None:
        blink_id = self.blink_id(self.json_body().get("id"))
        self.run(lambda conn: store.delete(conn, self.username, blink_id), changes=True)


class MuteHandler(_BlinksHandler):
    def post(self) -> None:
        body = self.json_body()
        self.run(lambda conn: store.mute(conn, self.username, body.get("username"), body.get("muted")), changes=True)


class MutedHandler(_BlinksHandler):
    def get(self) -> None:
        self.run(lambda conn: store.muted_list(conn, self.username))


class AudienceHandler(_BlinksHandler):
    def get(self) -> None:
        self.run(lambda conn: store.audience_info(conn, self.username))

    def post(self) -> None:
        raw = self.json_body().get("audience")
        if not isinstance(raw, dict):
            raise ApiError(400, "bad_audience", "audience")
        self.run(lambda conn: store.set_audience(conn, self.username, raw))


@tornado.web.stream_request_body
class MediaPostHandler(_BlinksHandler):
    """A photo or video blink. The body is spooled to a temp file as it arrives, never held in memory."""

    max_body_bytes = MEDIA_REQUEST_MAX
    _spool_path = ""
    _spool: Any = None
    _received = 0
    _too_big = False

    def prepare(self) -> None:
        super().prepare()
        if self._finished:
            return
        try:
            self.request.connection.set_max_body_size(MEDIA_REQUEST_MAX)
        except (AttributeError, RuntimeError):
            pass
        fd, path = tempfile.mkstemp(prefix="aird_blink_body_")
        self._spool = os.fdopen(fd, "wb")
        self._spool_path = path

    def data_received(self, chunk: bytes) -> None:
        if self._spool is None or self._spool.closed or not chunk:
            return
        self._received += len(chunk)
        if self._received > MEDIA_REQUEST_MAX:
            self._too_big = True
            self._close_spool()
            return
        self._spool.write(chunk)

    def _close_spool(self) -> None:
        if self._spool is not None and not self._spool.closed:
            self._spool.close()

    def _unlink_spool(self) -> None:
        self._close_spool()
        if self._spool_path:
            try:
                os.unlink(self._spool_path)
            except OSError:
                pass
            self._spool_path = ""

    def on_finish(self) -> None:
        self._unlink_spool()
        super().on_finish()

    def on_connection_close(self) -> None:
        self._unlink_spool()
        super().on_connection_close()

    @staticmethod
    def _process(path: str, content_type: str, username: str) -> tuple[dict[str, Any], store.Change]:
        try:
            form = upload.read_form(path, content_type)
        except upload.FormError as problem:
            raise store.BlinkError(400, "bad_request", str(problem)) from None
        try:
            raw = form.fields.get("audience", "").strip()
            try:
                audience_raw = json.loads(raw) if raw else None
            except ValueError:
                raise store.BlinkError(400, "bad_audience", "audience") from None
            with db.session() as conn:
                return store.post_media(
                    conn,
                    username,
                    kind=form.fields.get("kind", "").strip(),
                    file_path=form.files.get("file"),
                    thumb_path=form.files.get("poster"),
                    duration=form.fields.get("duration"),
                    caption=form.fields.get("caption"),
                    audience_raw=audience_raw,
                    blink_id_raw=form.fields.get("id", "").strip() or None,
                    sealed_files=form.fields.get("e2e"),
                    media_type=form.fields.get("mediaType"),
                    width=form.fields.get("width"),
                    height=form.fields.get("height"),
                    epoch=form.fields.get("epoch"),
                )
        finally:
            form.cleanup()

    async def post(self) -> None:
        self._close_spool()
        if self._too_big:
            raise ApiError(413, "too_large")
        username = self.username
        content_type = self.request.headers.get("Content-Type", "")
        loop = asyncio.get_running_loop()
        try:
            # Pillow and copying up to 60 MB: off the IO loop.
            blink, change = await loop.run_in_executor(None, self._process, self._spool_path, content_type, username)
        except store.BlinkError as problem:
            raise ApiError(problem.status, problem.code, problem.detail) from None
        finally:
            self._unlink_spool()
        live.announce(change.tell)
        self.send_json(e2ee.for_app({"blink": blink}, self.request.headers.get("User-Agent")))


class FileHandler(_BlinksHandler):
    """A blink's photo or video (``media``) or a video's poster frame (``thumb``), for its poster and audience."""

    async def get(self, which: str, blink_id: str) -> None:
        await self._serve(which, blink_id)

    async def head(self, which: str, blink_id: str) -> None:
        await self._serve(which, blink_id)

    async def _serve(self, which: str, blink_id: str) -> None:
        viewer = self.username
        with db.session() as conn:
            row = store.live_row(conn, blink_id)
            if not store.may_see(conn, row, viewer):
                raise ApiError(404, "not_found")
        assert row is not None
        if which == "thumb":
            rel, content_type = str(row["thumb_rel"] or ""), media.PHOTO_TYPE
        else:
            rel, content_type = str(row["media_rel"] or ""), str(row["media_type"] or "")
        if int(row["e2e_epoch"] or 0) > 0:
            # Ciphertext (format §7.1): the device decrypts it to mediaType.
            content_type = "application/octet-stream"
        if not rel or not content_type:
            raise ApiError(404, "not_found")
        try:
            path = media.abs_path(str(row["poster"]), rel)
            size = os.path.getsize(path)
        except (ValueError, OSError):
            raise ApiError(404, "not_found") from None
        self.set_header("Content-Type", content_type)
        self.set_header("Cache-Control", "private, max-age=3600")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.set_header("Accept-Ranges", "bytes")
        from aird.core.http_range import parse_range_header

        header = self.request.headers.get("Range")
        byte_range = parse_range_header(header, size)
        if header and byte_range is None:
            unsatisfiable = _SUFFIX_RANGE.match(header.strip())
            if unsatisfiable and int(unsatisfiable.group(1)) >= size:
                self.set_status(416)
                self.set_header("Content-Range", f"bytes */{size}")
                self.clear_header("Content-Type")
                self.finish()
                return
        if byte_range is not None:
            start, length = byte_range.start, byte_range.length
            self.set_status(206)
            self.set_header("Content-Range", f"bytes {byte_range.start}-{byte_range.end}/{size}")
        else:
            start, length = 0, size
        self.set_header("Content-Length", str(length))
        if self.request.method == "HEAD":
            self.finish()
            return
        try:
            with open(path, "rb") as handle:
                handle.seek(start)
                left = length
                while left > 0:
                    chunk = handle.read(min(CHUNK, left))
                    if not chunk:
                        break
                    self.write(chunk)
                    left -= len(chunk)
                    await self.flush()
        except tornado.iostream.StreamClosedError:
            return
        self.finish()


def routes() -> list[tuple[str, type]]:
    blink = r"([A-Za-z0-9_-]{16,40})"
    return [
        (r"/api/next/blinks/rings", RingsHandler),
        (r"/api/next/blinks/list", ListHandler),
        (r"/api/next/blinks/text", TextHandler),
        (r"/api/next/blinks/media", MediaPostHandler),
        (r"/api/next/blinks/view", ViewHandler),
        (r"/api/next/blinks/viewers", ViewersHandler),
        (r"/api/next/blinks/delete", DeleteHandler),
        (r"/api/next/blinks/mute", MuteHandler),
        (r"/api/next/blinks/muted", MutedHandler),
        (r"/api/next/blinks/audience", AudienceHandler),
        (r"/api/next/blinks/prepare", PrepareHandler),
        (r"/api/next/blinks/ready", ReadyHandler),
        (rf"/api/next/blinks/(media|thumb)/{blink}", FileHandler),
    ]
