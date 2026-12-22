"""HTTP for spaces (flag ``e2ee``). The space id goes in the path URL-encoded (``encodeURIComponent``):
``vault:ana/root`` is ``vault%3Aana%2Froot``.

``GET  /api/keys/spaces/<space>[?before=<e>]``  → ``{space, kind, state, epoch, rotateNeeded, ready, public, members:[{user,on}],
                                                waiting, myWrap?, epochs:[{record,sig}]}`` (403 ``not_member``)
``POST /api/keys/spaces/batch``                 ``{spaces:[…]}`` (≤ 200) → ``{spaces:[answer | {space, error}]}``, newest epoch only
``POST /api/keys/spaces/<space>/epochs``        ``{record, sig, wraps:{member: wrap}, legacy?}`` → ``{space, epoch, ignored}``
                                                (active device; 409 ``stale_epoch`` / ``not_ready``; 422 ``missing_wraps``)
``POST /api/keys/spaces/<space>/wraps``         ``{epoch, wraps}`` → ``{space, epoch, filled, skipped}`` (active device holding the key)
``GET  /api/keys/grants``                       → ``{grants:[{space, epoch, members}], ready:[{space, kind}], rotate:[space…]}``
"""

from __future__ import annotations

from typing import Any

from aird.next.keys import spaces
from aird.next.keys.errors import fail, malformed
from aird.next.keys.http import KeysHandler

SPACE = r"([^/?#]{3,1200})"


class SpaceHandler(KeysHandler):
    def get(self, space: str) -> None:
        before_raw = self.get_query_argument("before", "")
        before = None
        if before_raw:
            if not before_raw.isdigit() or len(before_raw) > 9:
                raise malformed("before")
            before = int(before_raw)
        self.send_json(spaces.describe(self.kdb, space, self.username, before=before))


class BatchHandler(KeysHandler):
    def post(self) -> None:
        wanted = self.json_body().get("spaces")
        if not isinstance(wanted, list):
            raise malformed("spaces")
        if len(wanted) > spaces.MAX_BATCH:
            raise fail(413, "too_large", "spaces")
        names = list(dict.fromkeys(s for s in wanted if isinstance(s, str)))
        self.send_json({"spaces": spaces.describe_many(self.kdb, names, self.username)})


class EpochsHandler(KeysHandler):
    max_body_bytes = 4 * 1024 * 1024

    def post(self, space: str) -> None:
        self.send_json(spaces.new_epoch(self.kdb, space, self.username, self.device_id, self.json_body()))


class WrapsHandler(KeysHandler):
    max_body_bytes = 4 * 1024 * 1024

    def post(self, space: str) -> None:
        self.send_json(spaces.fill_wraps(self.kdb, space, self.username, self.device_id, self.json_body()))


class GrantsHandler(KeysHandler):
    def get(self) -> None:
        self.send_json(spaces.grants_for(self.kdb, self.username))


def routes() -> list[tuple[str, Any]]:
    return [
        (r"/api/keys/spaces/batch", BatchHandler),
        (rf"/api/keys/spaces/{SPACE}/epochs", EpochsHandler),
        (rf"/api/keys/spaces/{SPACE}/wraps", WrapsHandler),
        (rf"/api/keys/spaces/{SPACE}", SpaceHandler),
        (r"/api/keys/grants", GrantsHandler),
    ]
