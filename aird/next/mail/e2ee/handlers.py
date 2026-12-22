"""HTTP for "Encrypt my stored mail" (flag ``e2ee``; JSON; writes device-signed like ``/api/keys``).

``GET  /api/mail/e2ee``                → the switch: ``{state, ready, available, mailbox, address, fp, keyType,
                                         warnings, existing, onAt, offAt, keys: [{fp, algo, publicKey, sealed,
                                         created, used}], shared: "not_supported"}``
``POST /api/mail/e2ee/keys``           ``{fp, algo, publicKey, sealed, attest:{record, sig}}`` → ``{fp, created}``
``POST /api/mail/e2ee/on``             ``{fp, confirm: "ENCRYPT", existing?}`` → the switch
                                         (422 ``key_rejected`` when Stalwart refuses the key; 503 ``unavailable``)
``POST /api/mail/e2ee/off``            ``{}`` → the switch (Stalwart back to ``Disabled``; keys are kept)
``POST /api/mail/e2ee/existing``       ``{want}`` → the switch (the browser encrypts older mail when true)
``GET  /api/mail/e2ee/lookup?a=…``     → ``{keys: [{address, user, fp, algo, publicKey, attest}]}``: Aird
                                         addresses (up to 50) whose owners have the switch on

Every route answers 404 ``disabled`` while the ``e2ee`` flag is off (:class:`KeysHandler`).
The person must have turned encryption on (``/api/keys``) to make a key or turn
the switch on: the private key is sealed in their ``self:<user>`` space.
Shared mailboxes are not covered: only the person's own mailbox is changed.
"""

from __future__ import annotations

import asyncio
from typing import Any

from aird.next.keys import limits
from aird.next.keys import spaces as key_spaces
from aird.next.keys.errors import fail, malformed
from aird.next.keys.http import KeysHandler
from aird.next.mail.e2ee import atrest, checks, store

CONFIRM = "ENCRYPT"
MAX_LOOKUP = 50

_locks: dict[str, asyncio.Lock] = {}


def _lock(username: str) -> asyncio.Lock:
    found = _locks.get(username)
    if found is None:
        found = _locks[username] = asyncio.Lock()
    return found


def view(conn: Any, username: str) -> dict[str, Any]:
    """What ``GET /api/mail/e2ee`` answers."""
    row = store.switch(conn, username)
    box = store.mailbox(conn, username)
    return {
        "state": row["state"] if box else "off",
        "ready": key_spaces.is_on(conn, username),
        "available": atrest.available(),
        "mailbox": bool(box),
        "address": box["address"] if box else "",
        "fp": row["fingerprint"] if row["state"] == "on" else "",
        "keyType": row["key_type"],
        "warnings": list(row["warnings"]),
        "existing": bool(row["existing"]),
        "onAt": row["on_at"],
        "offAt": row["off_at"],
        "keys": [
            {"fp": k["fingerprint"], "algo": k["algo"], "publicKey": k["public_key"], "sealed": k["sealed_key"],
             "created": k["created_at"], "used": k["used_at"] is not None}
            for k in store.keys(conn, username)
        ],
        "shared": "not_supported",
    }


class _Handler(KeysHandler):
    plugin = "mail"
    max_body_bytes = 96 * 1024

    def _needs_keys(self) -> None:
        if not key_spaces.is_on(self.kdb, self.username):
            raise fail(409, "not_on", "keys")

    def _mailbox(self) -> dict[str, str]:
        box = store.mailbox(self.kdb, self.username)
        if box is None:
            raise fail(409, "no_mailbox")
        return box


class StateHandler(_Handler):
    def get(self) -> None:
        self.send_json(view(self.kdb, self.username))


class KeysHandlerRoute(_Handler):
    def post(self) -> None:
        self._needs_keys()
        username = self.username
        box = self._mailbox()
        checked = checks.mail_key(self.json_body(), username=username, address=box["address"], conn=self.kdb)
        old = store.key(self.kdb, username, checked["fingerprint"])
        if old is not None and old["public_key"] != checked["public_key"]:
            raise fail(409, "exists", "fp")
        if old is None and store.count_keys(self.kdb, username) >= store.MAX_KEYS:
            raise fail(409, "too_many", "keys")
        saved = store.add_key(self.kdb, username, **checked)
        self.send_json({"fp": saved["fingerprint"], "created": saved["created_at"]})


class OnHandler(_Handler):
    async def post(self) -> None:
        self._needs_keys()
        username = self.username
        body = self.json_body()
        if body.get("confirm") != CONFIRM:
            raise malformed("confirm")
        fp = checks.fingerprint(body.get("fp"))
        existing = body.get("existing", None)
        if existing is not None and not isinstance(existing, bool):
            raise malformed("existing")
        box = self._mailbox()
        async with _lock(username):
            found = store.key(self.kdb, username, fp)
            if found is None:
                raise fail(404, "not_found", "fp")
            row = store.switch(self.kdb, username)
            reuse = (row["stalwart_key_id"], row["stalwart_key_fp"]) if row["account_id"] == box["account_id"] else ("", "")
            try:
                got = await atrest.turn_on(box["account_id"], found["public_key"], fp, reuse=reuse)
            except atrest.AtRestError as exc:
                if exc.code in ("rejected", "mismatch"):
                    store.drop_unused_key(self.kdb, username, fp)
                    raise fail(422, "key_rejected", exc.detail) from None
                if exc.code == "unavailable":
                    raise fail(503, "unavailable", "mail_admin") from None
                raise fail(502, "upstream_failed", exc.detail) from None
            store.mark_used(self.kdb, username, fp)
            fields: dict[str, Any] = {
                "state": "on", "fingerprint": fp, "stalwart_key_id": got.key_id, "stalwart_key_fp": fp,
                "account_id": box["account_id"], "key_type": got.key_type, "warnings": got.warnings,
                "on_at": store.now_ms(),
            }
            if existing is not None:
                fields["existing"] = existing
            store.save_switch(self.kdb, username, **fields)
        self.send_json(view(self.kdb, username))


class OffHandler(_Handler):
    async def post(self) -> None:
        username = self.username
        box = self._mailbox()
        async with _lock(username):
            try:
                await atrest.turn_off(box["account_id"])
            except atrest.AtRestError as exc:
                if exc.code == "unavailable":
                    raise fail(503, "unavailable", "mail_admin") from None
                raise fail(502, "upstream_failed", exc.detail) from None
            store.save_switch(self.kdb, username, state="off", fingerprint="", off_at=store.now_ms())
        self.send_json(view(self.kdb, username))


class ExistingHandler(_Handler):
    def post(self) -> None:
        want = self.json_body().get("want")
        if not isinstance(want, bool):
            raise malformed("want")
        username = self.username
        if want and store.switch(self.kdb, username)["state"] != "on":
            raise fail(409, "not_on", "mail")
        store.save_switch(self.kdb, username, existing=want)
        self.send_json(view(self.kdb, username))


class LookupHandler(_Handler):
    def get(self) -> None:
        # Composers ask as recipients change; the shared "public" bucket caps it at 300 a minute.
        limits.check("public", f"mail-lookup:{self.username}")
        asked = [a.strip().lower() for a in self.get_query_arguments("a") if a and a.strip()]
        if len(asked) > MAX_LOOKUP:
            raise malformed("a")
        owners = store.owners_of(self.kdb, asked)
        keys = store.published(self.kdb, list(owners.values()))
        out = []
        for address in sorted(owners):
            user = owners[address]
            found = keys.get(user)
            if found is None or not key_spaces.is_on(self.kdb, user):
                continue
            out.append({"address": address, "user": user, "fp": found["fingerprint"], "algo": found["algo"],
                        "publicKey": found["public_key"], "attest": found["attest"]})
        self.send_json({"keys": out})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/mail/e2ee", StateHandler),
        (r"/api/mail/e2ee/keys", KeysHandlerRoute),
        (r"/api/mail/e2ee/on", OnHandler),
        (r"/api/mail/e2ee/off", OffHandler),
        (r"/api/mail/e2ee/existing", ExistingHandler),
        (r"/api/mail/e2ee/lookup", LookupHandler),
    ]
