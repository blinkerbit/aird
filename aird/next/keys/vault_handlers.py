"""HTTP for Encrypted storage's server half (flag ``e2ee``). See :mod:`aird.next.keys.vault`.

Signed in
``GET    /api/keys/vault/<owner>/<folderId>``             → ``{rev, manifest, parent, key?}`` (owner, member, or member of a shared parent)
``PUT    /api/keys/vault/<owner>/<folderId>``             ``{baseRev, manifest, parent?, key?}`` → ``{rev}`` (owner; 409 ``stale_rev`` with ``rev``, ``manifest``)
``DELETE /api/keys/vault/<owner>/<folderId>``             → ``{deleted: true}`` (owner; 409 ``not_empty``)
``GET    /api/keys/vault/<owner>/<folderId>/members``     → ``{owner, folder, space, members}``
``POST   /api/keys/vault/<owner>/<folderId>/members``     ``{user}`` (owner) → the same
``DELETE /api/keys/vault/<owner>/<folderId>/members/<u>`` (owner, or ``u`` leaving) → ``{removed}``
``GET    /api/keys/vault/<owner>/<folderId>/o/<objectId>`` ciphertext with Range (anyone who may read the folder)
``GET    /api/keys/vault-shared``                       → ``{folders: [{owner, folder, space, role, addedAt, rev, updatedAt}]}`` shared with me
``GET    /api/keys/vault-shares[?folderId=]``             → ``{shares: [{id, folderId, objects, expiresAt, revokedAt, createdAt, opens}]}``
``POST   /api/keys/vault-shares``                         ``{folderId, objects: [ids] | '*', expiresAt?}`` → ``{id, share}``
``DELETE /api/keys/vault-shares/<id>``                    → the share, revoked

Signed out (guest links; 300 requests a minute per address)
``GET /v/<id>``                                 the guest page (the build's ``public-vault`` entry; 503 while not built)
``GET /api/public/vault/<id>``                  → ``{objects: [{id, size}], manifest?}``
``GET /api/public/vault/<id>/o/<objectId>``     ciphertext with Range
All three answer 410 ``expired`` / ``revoked`` once the link has ended, and 404 for an unknown link.
"""

from __future__ import annotations

import html
from typing import Any

from aird.handlers.base_handler import BaseHandler
from aird.next import flags
from aird.next.keys import limits, vault
from aird.next.keys.errors import KeysError, malformed
from aird.next.keys.http import KeysDb, KeysHandler, serve_ciphertext

OWNER = r"([^/?#]{1,128})"
FOLDER = r"(root|[A-Za-z0-9_-]{22})"
ID = r"([A-Za-z0-9_-]{22})"


class VaultHandler(KeysHandler):
    max_body_bytes = vault.MAX_MANIFEST_BYTES + 64 * 1024

    def get(self, owner: str, folder: str) -> None:
        self.send_json(vault.get_manifest(self.kdb, self.username, owner, folder))

    def put(self, owner: str, folder: str) -> None:
        self.send_json(vault.put_manifest(self.kdb, self.username, owner, folder, self.json_body()))

    def delete(self, owner: str, folder: str) -> None:
        vault.delete_folder(self.kdb, self.username, owner, folder)
        self.send_json({"deleted": True})


class VaultMembersHandler(KeysHandler):
    def get(self, owner: str, folder: str) -> None:
        self.send_json(vault.members(self.kdb, self.username, owner, folder))

    def post(self, owner: str, folder: str) -> None:
        self.send_json(vault.add_member(self.kdb, self.username, owner, folder, self.json_body().get("user")))


class VaultMemberHandler(KeysHandler):
    def delete(self, owner: str, folder: str, user: str) -> None:
        self.send_json(vault.remove_member(self.kdb, self.username, owner, folder, user))


class VaultObjectHandler(KeysHandler):
    async def get(self, owner: str, folder: str, object_id: str) -> None:
        path = vault.member_object(self.kdb, self.username, owner, folder, object_id)
        await serve_ciphertext(self, path, f"{object_id}.e2e")

    async def head(self, owner: str, folder: str, object_id: str) -> None:
        await self.get(owner, folder, object_id)


class VaultSharedHandler(KeysHandler):
    def get(self) -> None:
        self.send_json({"folders": vault.shared_with(self.kdb, self.username)})


class VaultSharesHandler(KeysHandler):
    def get(self) -> None:
        folder = self.get_query_argument("folderId", "") or None
        if folder is not None and not vault.FOLDER_RE.match(folder):
            raise malformed("folderId")
        self.send_json({"shares": vault.list_shares(self.kdb, self.username, folder)})

    def post(self) -> None:
        self.send_json(vault.create_share(self.kdb, self.username, self.json_body()))


class VaultShareHandler(KeysHandler):
    def delete(self, share_id: str) -> None:
        self.send_json(vault.revoke_share(self.kdb, self.username, share_id))


# --------------------------------------------------------------------------- signed out


def _client_ip(handler: Any) -> str:
    from aird.core.security import client_ip_of

    return client_ip_of(handler.request) or "unknown"


class _Public(KeysHandler):
    allow_anonymous = True

    def prepare(self) -> None:
        super().prepare()
        if self._finished:
            return
        limits.check("public", _client_ip(self))
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Robots-Tag", "noindex, nofollow")


class PublicVaultHandler(_Public):
    def get(self, share_id: str) -> None:
        self.send_json(vault.public_listing(self.kdb, share_id))


class PublicVaultObjectHandler(_Public):
    async def get(self, share_id: str, object_id: str) -> None:
        path = vault.public_object(self.kdb, share_id, object_id)
        await serve_ciphertext(self, path, f"{object_id}.e2e")

    async def head(self, share_id: str, object_id: str) -> None:
        await self.get(share_id, object_id)


NOT_BUILT = "This page isn't installed on this server yet."
ENDED = {
    "expired": ("This link has expired", "Ask the person who sent it for a new one."),
    "revoked": ("This link was turned off", "Ask the person who sent it for a new one."),
    "not_found": ("This link doesn't work", "Check that you have the whole link, or ask for a new one."),
}
STYLE = (
    ":root{color-scheme:light dark}"
    "body{margin:0;background:#f5f5f7;color:#111;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}"
    "main{max-width:32rem;margin:0 auto;padding:18vh 16px 0}"
    "h1{margin:0 0 8px;font-size:1.375rem;line-height:1.3}p{margin:0;color:#555}"
    "@media (prefers-color-scheme:dark){body{background:#111;color:#eee}p{color:#aaa}}"
)


class VaultPageHandler(KeysDb, BaseHandler):
    """``GET /v/<id>``: the signed-out guest page that reads the key from ``location.hash``."""

    def shell_eligible(self) -> bool:
        return False

    def _begin(self, status: int) -> None:
        self.set_status(status)
        self.set_header("Content-Type", "text/html; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Robots-Tag", "noindex, nofollow")
        self._set_csp_header()

    def _head(self, title: str) -> str:
        return (
            '<!doctype html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">'
            f"<title>{html.escape(title)}</title>"
        )

    def _notice(self, status: int, title: str, body: str) -> None:
        self._begin(status)
        self.finish(
            f"{self._head(title + ' - Aird')}<style>{STYLE}</style></head>"
            f'<body><main id="app" data-section="vault" data-view="ended"><h1>{html.escape(title)}</h1>'
            f"<p>{html.escape(body)}</p></main></body></html>"
        )

    def get(self, share_id: str) -> None:
        if not flags.enabled("e2ee"):
            self._notice(404, *ENDED["not_found"])
            return
        try:
            limits.check("public", _client_ip(self))
            vault.open_share(self.kdb, share_id)
        except KeysError as exc:
            if exc.status_code == 429:
                self.set_header("Retry-After", "60")
                self._notice(429, "Too many requests", "Wait a minute, then try again.")
                return
            self._notice(exc.status_code, *ENDED.get(exc.code, ENDED["not_found"]))
            return
        from aird.next.core.assets import public_entry_tags

        self._begin(200)
        tags = public_entry_tags(self, "vault")
        if not tags:
            self._notice(503, "Not built", NOT_BUILT)
            return
        self.finish(
            f"{self._head('Shared with you - Aird')}{tags}</head>"
            f'<body><div id="app" data-section="vault" data-share="{html.escape(share_id, quote=True)}"></div>'
            "<noscript>This page needs JavaScript to unlock the shared files in your browser.</noscript></body></html>"
        )


def routes() -> list[tuple[str, Any]]:
    return [
        (rf"/api/keys/vault/{OWNER}/{FOLDER}", VaultHandler),
        (rf"/api/keys/vault/{OWNER}/{FOLDER}/members", VaultMembersHandler),
        (rf"/api/keys/vault/{OWNER}/{FOLDER}/members/{OWNER}", VaultMemberHandler),
        (rf"/api/keys/vault/{OWNER}/{FOLDER}/o/{ID}", VaultObjectHandler),
        (r"/api/keys/vault-shared", VaultSharedHandler),
        (r"/api/keys/vault-shares", VaultSharesHandler),
        (rf"/api/keys/vault-shares/{ID}", VaultShareHandler),
        (rf"/api/public/vault/{ID}", PublicVaultHandler),
        (rf"/api/public/vault/{ID}/o/{ID}", PublicVaultObjectHandler),
        (rf"/v/{ID}", VaultPageHandler),
    ]
