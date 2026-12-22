"""What every keys endpoint shares: the flag, the device header, write caps and a database connection.

:class:`KeysHandler` is :class:`~aird.next.core.http.NextJsonHandler` with

* ``flag = "e2ee"`` (404 ``disabled`` while it is off, before anything else);
* the ``X-Aird-Device`` header read on every signed-in call
  (:func:`aird.next.keys.devices.identify`: ``401 device_removed``, session
  link, last seen);
* the per-person write cap (``limits.LIMITS["write"]``) on POST/PUT/PATCH/DELETE;
* device-signed writes (:mod:`aird.next.keys.reqsig`, format §3.0): every
  POST/PUT/PATCH/DELETE needs ``X-Aird-Device-Sig`` from the ``X-Aird-Device``
  device, checked against its stored ``record.ed`` or, on the routes that
  bring a new device (:attr:`KeysHandler.signed_record`), the record in the
  body. A pending device may sign only those routes and its own self-approve
  (:meth:`KeysHandler.pending_allowed`); anything else is 403 ``device_required``;
* :attr:`kdb`, a connection to the main database opened on first use and
  closed when the request ends.

:func:`serve_ciphertext` answers an Encrypted storage object with Range support.
"""

from __future__ import annotations

import os
import sqlite3
from typing import Any, ClassVar

import tornado.iostream

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.keys import devices, limits, reqsig, store, verify
from aird.next.keys.errors import fail, malformed
from aird.next.keys.schema import connect, loads, ready

FLAG = "e2ee"
WRITES = frozenset({"POST", "PUT", "PATCH", "DELETE"})
CHUNK = 256 * 1024


class KeysDb:
    """Mixin: :attr:`kdb`, a main-database connection for this request."""

    _keys_db: sqlite3.Connection | None = None

    @property
    def kdb(self) -> sqlite3.Connection:
        if self._keys_db is None:
            conn = connect()
            if conn is None:
                raise ApiError(503, "unavailable", "database")
            self._keys_db = conn
        return self._keys_db

    def on_finish(self) -> None:
        conn, self._keys_db = self._keys_db, None
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        parent = getattr(super(), "on_finish", None)
        if parent is not None:
            parent()


class KeysHandler(KeysDb, NextJsonHandler):
    """A signed-in ``/api/keys/*`` endpoint (see the module docstring)."""

    flag: ClassVar[str | None] = FLAG
    max_body_bytes: ClassVar[int] = 256 * 1024

    #: Where a POST's body carries the signing device's own record (setup, reset,
    #: a new device); the signature is checked against that record's ``ed``.
    signed_record: ClassVar[tuple[str, ...] | None] = None

    device_id: str | None = None
    device: Any = None

    def prepare(self) -> None:
        super().prepare()
        if self._finished or self.allow_anonymous:
            return
        username = self.username
        writing = self.request.method in WRITES
        if writing:
            limits.check("write", username)
        raw = (self.request.headers.get("X-Aird-Device") or "").strip()
        if raw and verify.DEVICE_ID_RE.match(raw):
            from aird.core.security import client_ip_of

            self.device_id = raw
            self.device = devices.identify(self.kdb, username, raw, self.session_id(), client_ip_of(self.request))
        if writing:
            self._check_signed()

    def pending_allowed(self) -> bool:
        """Whether a pending device may make this (signed) request; see :class:`ApproveHandler`."""
        return False

    def _check_signed(self) -> None:
        if not self.device_id:
            raise reqsig.bad("device")
        method = str(self.request.method)
        record_path = self.signed_record if method == "POST" else None
        if record_path is not None:
            record = self.json_body()
            for step in record_path:
                record = record.get(step) if isinstance(record, dict) else None
            where = ".".join(record_path)
            if not isinstance(record, dict) or record.get("id") != self.device_id:
                raise malformed(f"{where}.id")
            ed_pk = record.get("ed")
            verify.b64(ed_pk, f"{where}.ed", verify.ED_PK)
        else:
            if self.device is None:
                raise reqsig.bad("unknown_device")
            ed_pk = (loads(self.device["record_json"]) or {}).get("ed")
            if not isinstance(ed_pk, str):
                raise reqsig.bad("unknown_device")
        reqsig.check(
            method=method,
            path_and_query=self.request.uri or self.request.path,
            body=self.request.body or b"",
            header=self.request.headers.get(reqsig.HEADER),
            device_id=self.device_id,
            ed_pk=ed_pk,
        )
        if record_path is None and self.device["state"] != "active" and not self.pending_allowed():
            raise fail(403, "forbidden", "device_required")

    def session_id(self) -> str | None:
        try:
            value = self.get_session_id()
        except Exception:  # noqa: BLE001
            return None
        return str(value) if value else None

    def active_device(self) -> Any:
        """This request's device if it is active, else 403 ``forbidden`` / ``device_required``."""
        if not self.device_id:
            raise fail(403, "forbidden", "device_required")
        found = store.device(ready(self.kdb), self.username, self.device_id)
        if found is None or found["state"] != "active":
            raise fail(403, "forbidden", "device_required")
        return found


async def serve_ciphertext(handler: Any, path: str, name: str) -> None:
    """Send *path* as ``application/octet-stream`` with ``Accept-Ranges`` (206 for a range, 416 when unsatisfiable)."""
    from aird.core.http_range import parse_range_header

    try:
        size = os.path.getsize(path)
    except OSError:
        raise fail(404, "not_found") from None
    handler.set_header("Content-Type", "application/octet-stream")
    handler.set_header("Accept-Ranges", "bytes")
    handler.set_header("Content-Disposition", f'attachment; filename="{name}"')
    handler.set_header("X-Content-Type-Options", "nosniff")
    handler.set_header("Cache-Control", "private, no-store")
    handler.set_header("Content-Security-Policy", "default-src 'none'; sandbox")
    handler.set_header("Cross-Origin-Resource-Policy", "same-origin")
    handler.set_header("Referrer-Policy", "no-referrer")
    start, end = 0, size - 1
    asked = (handler.request.headers.get("Range") or "").strip()
    if asked.lower().startswith("bytes="):
        wanted = parse_range_header(asked, size)
        if wanted is None:
            handler.set_status(416)
            handler.set_header("Content-Range", f"bytes */{size}")
            handler.finish()
            return
        start, end = wanted.start, wanted.end
        handler.set_status(206)
        handler.set_header("Content-Range", f"bytes {start}-{end}/{size}")
    length = max(0, end - start + 1)
    handler.set_header("Content-Length", str(length))
    if handler.request.method == "HEAD":
        handler.finish()
        return
    try:
        with open(path, "rb") as source:
            source.seek(start)
            left = length
            while left > 0:
                chunk = source.read(min(CHUNK, left))
                if not chunk:
                    break
                left -= len(chunk)
                handler.write(chunk)
                await handler.flush()
    except tornado.iostream.StreamClosedError:
        return
    handler.finish()
