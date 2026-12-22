"""Encrypted storage: manifests (rev 409), shared folders, objects with Range, guest links (expiry, revoke)."""

from __future__ import annotations

import os
from unittest import mock

from aird.next import keys
from aird.next.keys import vault
from aird.next.keys.schema import now_ms
from tests.next.keys.support import KeysHttpTest, rand, space_path

SUB = "B" * 22
OBJ = "C" * 22
OTHER = "D" * 22


def manifest():
    return {"v": 1, "iv": rand(12), "ct": rand(300)}


def put_object(owner: str, folder: str, object_id: str, data: bytes) -> str:
    path = vault.folder_dir(owner, folder, create=True)
    full = os.path.join(path, object_id + ".e2e")
    with open(full, "wb") as handle:
        handle.write(data)
    return full


class Manifests(KeysHttpTest):
    def test_rev_conflicts(self):
        self.turn_on("ana")
        first = manifest()
        assert self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": first}, expect=200) == {"rev": 1}
        got = self.call("/api/keys/vault/ana/root", expect=200)
        assert got == {"rev": 1, "manifest": first, "parent": None}
        stale = self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=409)
        assert stale["error"] == "stale_rev" and stale["rev"] == 1 and stale["manifest"] == first
        second = manifest()
        assert self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 1, "manifest": second}, expect=200) == {"rev": 2}
        assert self.call("/api/keys/vault/ana/root")["manifest"] == second
        assert os.path.isdir(vault.folder_dir("ana", "root"))

    def test_root_key_and_parent(self):
        self.turn_on("ana")
        key = f"e2e1.1.{rand(12)}.{rand(48)}"
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest(), "key": key}, expect=200)
        assert self.call("/api/keys/vault/ana/root")["key"] == key
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 1, "manifest": manifest(), "key": "plain"}, expect=422)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 0, "manifest": manifest(), "key": key}, expect=422)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 0, "manifest": manifest(), "parent": SUB}, expect=422)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 0, "manifest": manifest(), "parent": "root"}, expect=200)
        assert self.call(f"/api/keys/vault/ana/{SUB}")["parent"] == "root"
        # A later write without parent keeps it.
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 1, "manifest": manifest()}, expect=200)
        assert self.call(f"/api/keys/vault/ana/{SUB}")["parent"] == "root"

    def test_limits_and_owner_only(self):
        from aird.next.keys.errors import KeysError

        self.turn_on("ana")
        with self.assertRaises(KeysError) as caught:  # ben is off (and has no device to sign a request with)
            vault.put_manifest(self.db, "ben", "ben", "root", {"baseRev": 0, "manifest": manifest()})
        assert caught.exception.code == "not_on"
        self.turn_on("ben")
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, user="ben", expect=403)
        big = {"v": 1, "iv": rand(12), "ct": rand(2 * 1024 * 1024)}
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": big}, expect=413)
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": {"v": 1, "iv": "x"}}, expect=422)
        self.call("/api/keys/vault/ana/root", expect=404)
        self.call("/api/keys/vault/ana/root", user="ben", expect=404)

    def test_delete_only_when_empty(self):
        self.turn_on("ana")
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=200)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 0, "manifest": manifest(), "parent": "root"}, expect=200)
        assert self.call("/api/keys/vault/ana/root", "DELETE", expect=409)["error"] == "not_empty"
        put_object("ana", SUB, OBJ, b"x" * 200)
        assert self.call(f"/api/keys/vault/ana/{SUB}", "DELETE", expect=409)["error"] == "not_empty"
        os.remove(os.path.join(vault.folder_dir("ana", SUB), OBJ + ".e2e"))
        self.turn_on("ben")
        share = self.call("/api/keys/vault-shares", "POST", {"folderId": SUB, "objects": "*"}, expect=200)
        self.call(f"/api/keys/vault/ana/{SUB}", "DELETE", user="ben", expect=403)
        self.call(f"/api/keys/vault/ana/{SUB}", "DELETE", expect=200)
        assert not os.path.isdir(vault.folder_dir("ana", SUB))
        assert self.call(f"/api/public/vault/{share['id']}", user=None, expect=410)["error"] == "revoked"
        self.call("/api/keys/vault/ana/root", "DELETE", expect=200)


class SharedFolders(KeysHttpTest):
    def test_members_read_and_the_space_follows(self):
        ana = self.turn_on("ana")
        self.turn_on("ben")
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=200)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 0, "manifest": manifest(), "parent": "root"}, expect=200)
        self.call(f"/api/keys/vault/ana/{SUB}", user="ben", expect=404)
        listed = self.call("/api/keys/vault/ana/root/members", "POST", {"user": "ben"}, expect=200)
        assert listed["members"] == ["ben"] and listed["space"] == "vault:ana/root"
        # Ben reads the shared folder and, through it, the subfolder; Cleo doesn't.
        assert self.call("/api/keys/vault/ana/root", user="ben", expect=200)["rev"] == 1
        assert self.call(f"/api/keys/vault/ana/{SUB}", user="ben", expect=200)["parent"] == "root"
        self.call(f"/api/keys/vault/ana/{SUB}", user="cleo", expect=404)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 1, "manifest": manifest()}, user="ben", expect=403)
        # The folder's space has ana and ben; make epoch 1 and see ben's wrap.
        state = self.call(space_path("vault:ana/root"), expect=200)
        assert [m["user"] for m in state["members"]] == ["ana", "ben"] and state["ready"] is True
        from tests.next.keys.support import wrap_for

        body = {**ana.epoch("vault:ana/root", 1), "wraps": {u: wrap_for(self.person(u).current.enc) for u in ("ana", "ben")}}
        self.call(space_path("vault:ana/root", "/epochs"), "POST", body, device=ana.device.id, expect=200)
        # Ben leaves: his wrap goes and the space needs a new epoch.
        self.call("/api/keys/vault/ana/root/members/ben", "DELETE", user="ben", expect=200)
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE member = 'ben'").fetchone()[0] == 0
        assert keys.space_state(self.db, "vault:ana/root").rotate_needed
        self.call("/api/keys/vault/ana/root", user="ben", expect=404)

    def test_member_rules(self):
        self.turn_on("ana")
        self.turn_on("cleo")
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "ben"}, expect=404)  # no folder yet
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=200)
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "nobody"}, expect=404)
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "eve"}, expect=404)  # switched off
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "ana"}, expect=422)
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "ben"}, user="cleo", expect=403)
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "ben"}, expect=200)
        self.call("/api/keys/vault/ana/root/members/ben", "DELETE", user="cleo", expect=403)
        self.call("/api/keys/vault/ana/root/members/cleo", "DELETE", expect=404)

    def test_members_fetch_objects_with_range(self):
        self.turn_on("ana")
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=200)
        data = bytes(range(256)) * 4
        put_object("ana", "root", OBJ, data)
        response = self.raw(f"/api/keys/vault/ana/root/o/{OBJ}", headers={"Range": "bytes=10-19"})
        assert response.code == 206 and response.body == data[10:20]
        assert response.headers["Content-Range"] == f"bytes 10-19/{len(data)}"
        assert self.raw(f"/api/keys/vault/ana/root/o/{OBJ}", user="ben").code == 404
        self.call("/api/keys/vault/ana/root/members", "POST", {"user": "ben"}, expect=200)
        assert self.raw(f"/api/keys/vault/ana/root/o/{OBJ}", user="ben").body == data


class GuestLinks(KeysHttpTest):
    def setUp(self):
        super().setUp()
        self.turn_on("ana")
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=200)
        self.data = os.urandom(5000)
        put_object("ana", "root", OBJ, self.data)
        put_object("ana", "root", OTHER, b"other" * 30)

    def test_one_object_with_range(self):
        share = self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": [OBJ]}, expect=200)
        sid = share["id"]
        assert len(sid) == 22 and share["share"]["objects"] == [OBJ]
        listing = self.call(f"/api/public/vault/{sid}", user=None, expect=200)
        assert listing == {"objects": [{"id": OBJ, "size": 5000}]}, "no manifest for a list of objects"
        whole = self.raw(f"/api/public/vault/{sid}/o/{OBJ}", user=None)
        assert whole.code == 200 and whole.body == self.data and whole.headers["Accept-Ranges"] == "bytes"
        assert whole.headers["Content-Type"] == "application/octet-stream"
        part = self.raw(f"/api/public/vault/{sid}/o/{OBJ}", user=None, headers={"Range": "bytes=4096-"})
        assert part.code == 206 and part.body == self.data[4096:]
        assert part.headers["Content-Range"] == "bytes 4096-4999/5000" and part.headers["Content-Length"] == "904"
        tail = self.raw(f"/api/public/vault/{sid}/o/{OBJ}", user=None, headers={"Range": "bytes=-10"})
        assert tail.body == self.data[-10:]
        bad = self.raw(f"/api/public/vault/{sid}/o/{OBJ}", user=None, headers={"Range": "bytes=6000-7000"})
        assert bad.code == 416 and bad.headers["Content-Range"] == "bytes */5000"
        head = self.raw(f"/api/public/vault/{sid}/o/{OBJ}", "HEAD", user=None)
        assert head.code == 200 and head.headers["Content-Length"] == "5000" and head.body == b""
        # Objects outside the link aren't served.
        assert self.raw(f"/api/public/vault/{sid}/o/{OTHER}", user=None).code == 404
        assert self.db.execute("SELECT opens FROM e2e_vault_shares WHERE id = ?", (sid,)).fetchone()[0] == 1

    def test_whole_folder_link_carries_the_manifest(self):
        share = self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": "*"}, expect=200)
        listing = self.call(f"/api/public/vault/{share['id']}", user=None, expect=200)
        assert sorted(o["id"] for o in listing["objects"]) == sorted([OBJ, OTHER])
        assert listing["manifest"]["rev"] == 1 and listing["manifest"]["manifest"]["v"] == 1
        assert self.raw(f"/api/public/vault/{share['id']}/o/{OTHER}", user=None).body == b"other" * 30

    def test_expiry_and_revoke(self):
        share = self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": [OBJ], "expiresAt": now_ms() + 3_600_000},
                          expect=200)
        sid = share["id"]
        self.call(f"/api/public/vault/{sid}", user=None, expect=200)
        self.db.execute("UPDATE e2e_vault_shares SET expires_at = ? WHERE id = ?", (now_ms() - 1, sid))
        self.db.commit()
        assert self.call(f"/api/public/vault/{sid}", user=None, expect=410)["error"] == "expired"
        assert self.raw(f"/api/public/vault/{sid}/o/{OBJ}", user=None).code == 410
        second = self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": [OBJ]}, expect=200)["id"]
        self.turn_on("ben")
        self.call(f"/api/keys/vault-shares/{second}", "DELETE", user="ben", expect=404)
        revoked = self.call(f"/api/keys/vault-shares/{second}", "DELETE", expect=200)
        assert revoked["revokedAt"]
        assert self.call(f"/api/public/vault/{second}", user=None, expect=410)["error"] == "revoked"
        assert self.call(f"/api/public/vault/{rand(16)}", user=None, expect=404)["error"] == "not_found"
        listed = self.call("/api/keys/vault-shares", expect=200)["shares"]
        assert {s["id"] for s in listed} == {sid, second}

    def test_share_rules(self):
        self.call("/api/keys/vault-shares", "POST", {"folderId": SUB, "objects": [OBJ]}, expect=404)
        self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": []}, expect=422)
        self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": ["../x"]}, expect=422)
        self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": [OBJ], "expiresAt": now_ms() - 10}, expect=422)
        self.turn_on("ben")
        self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": [OBJ]}, user="ben", expect=404)  # ben has no such folder

    def test_guest_page(self):
        share = self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": [OBJ]}, expect=200)
        sid = share["id"]
        with mock.patch("aird.next.core.assets.public_entry_tags", return_value=""):
            page = self.raw(f"/v/{sid}", user=None)
        assert page.code == 503 and b"Not built" in page.body
        with mock.patch("aird.next.core.assets.public_entry_tags", return_value='<script type="module" src="/x.js"></script>'):
            page = self.raw(f"/v/{sid}", user=None)
        assert page.code == 200 and b'data-share="' + sid.encode() + b'"' in page.body
        assert page.headers["Referrer-Policy"] == "no-referrer" and "Content-Security-Policy" in page.headers
        self.call(f"/api/keys/vault-shares/{sid}", "DELETE", expect=200)
        page = self.raw(f"/v/{sid}", user=None)
        assert page.code == 410 and b"turned off" in page.body and b"<script" not in page.body
        assert self.raw(f"/v/{rand(16)}", user=None).code == 404

    def test_object_files_must_stay_inside_the_vault(self):
        outside = os.path.join(self.world.tmp, "secret.e2e")
        with open(outside, "wb") as handle:
            handle.write(b"secret")
        link = os.path.join(vault.folder_dir("ana", "root"), "E" * 22 + ".e2e")
        os.symlink(outside, link)
        assert vault.object_path("ana", "root", "E" * 22) is None
        share = self.call("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": "*"}, expect=200)
        listing = self.call(f"/api/public/vault/{share['id']}", user=None)
        assert "E" * 22 not in {o["id"] for o in listing["objects"]}
        assert self.raw(f"/api/public/vault/{share['id']}/o/{'E' * 22}", user=None).code == 404


class SharedWithMe(KeysHttpTest):
    def test_lists_folders_shared_with_the_person(self):
        self.turn_on("ana")
        self.turn_on("cleo")
        self.turn_on("ben")
        self.call("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": manifest()}, expect=200)
        self.call(f"/api/keys/vault/ana/{SUB}", "PUT", {"baseRev": 0, "manifest": manifest(), "parent": "root"}, expect=200)
        self.call("/api/keys/vault/cleo/root", "PUT", {"baseRev": 0, "manifest": manifest()}, user="cleo", expect=200)
        assert self.call("/api/keys/vault-shared", user="ben", expect=200) == {"folders": []}
        self.call(f"/api/keys/vault/ana/{SUB}/members", "POST", {"user": "ben"}, expect=200)
        self.db.execute("UPDATE e2e_vault_members SET created_at = 1000 WHERE owner = 'ana'")
        self.db.commit()
        self.call("/api/keys/vault/cleo/root/members", "POST", {"user": "ben"}, user="cleo", expect=200)
        folders = self.call("/api/keys/vault-shared", user="ben", expect=200)["folders"]
        assert [(f["owner"], f["folder"]) for f in folders] == [("cleo", "root"), ("ana", SUB)], "newest first"
        first = folders[1]
        assert first == {"owner": "ana", "folder": SUB, "space": f"vault:ana/{SUB}", "role": "reader", "addedAt": 1000,
                         "rev": 1, "updatedAt": first["updatedAt"]}
        assert "manifest" not in str(folders) and "key" not in first, "pointers only; the box comes from GET /vault"
        # What the list points at is readable by the person; the owner's own list is about others only.
        assert self.call(f"/api/keys/vault/ana/{SUB}", user="ben", expect=200)["rev"] == 1
        assert self.call("/api/keys/vault-shared", expect=200) == {"folders": []}
        assert self.call("/api/keys/vault-shared", user="dee", expect=200) == {"folders": []}
        # Leaving or a deleted folder drops it.
        self.call("/api/keys/vault/cleo/root/members/ben", "DELETE", user="ben", expect=200)
        self.call(f"/api/keys/vault/ana/{SUB}/members/ben", "DELETE", expect=200)
        assert self.call("/api/keys/vault-shared", user="ben", expect=200) == {"folders": []}

    def test_signed_in_and_flag(self):
        assert self.raw("/api/keys/vault-shared", user=None).code == 401
        self.world.flags_on.discard("e2ee")
        assert self.call("/api/keys/vault-shared", expect=404) == {"error": "disabled"}
