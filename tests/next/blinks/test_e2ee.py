"""End-to-end blinks (docs/build-notes/e2ee-built-G.md "Blinks"): a prepared id with its audience fixed, sealed
text and caption stored as given, encrypted files kept without Pillow, ciphertext served as such,
old Android told to update, and nothing different while the e2ee flag is off."""

from __future__ import annotations

import json
import os
import time
from unittest import mock

from tests.next.blinks.support import BlinksHttpTest, jpeg_bytes, multipart

IV = "A" * 16


def sealed(text_tag: str = "x", epoch: int = 1) -> str:
    """A value with the sealed-field shape (format §6.1); its letters stand in for ciphertext."""
    return f"e2e1.{epoch}.{IV}.{(text_tag * 30)[:30]}"


def sealed_file(size: int = 4000) -> bytes:
    """Bytes shaped like an encrypted file (format §7.1): magic, 64 KiB segments, one short segment."""
    header = b"AIRDE2E\x01" + (65536).to_bytes(4, "big") + bytes(84)
    return header + bytes(i % 251 for i in range(size + 16))


class E2EEBlinksTest(BlinksHttpTest):
    def setUp(self):
        super().setUp()
        from aird.next.keys import schema

        schema.forget_ready()
        self.addCleanup(schema.forget_ready)
        self.flags_on = {"blinks", "e2ee"}
        rows = schema.ready(self.db)
        for name in ("ana", "ben"):
            rows.execute(
                "INSERT INTO e2e_accounts (username, state, gen, keyring_json, created_at, updated_at) VALUES (?,?,?,?,?,?)",
                (name, "on", 1, "{}", 1, 1),
            )

    def prepare(self, audience=None, user="ana", expect=200):
        code, data = self.call("/api/next/blinks/prepare", "POST", {"audience": audience} if audience else {}, user=user)
        assert code == expect, (code, data)
        return data

    def make_e2e(self, blink_id: str, epoch: int = 1) -> None:
        """What the poster's device does with epoch 1 (aird.next.keys)."""
        now = int(time.time() * 1000)
        self.db.execute(
            "INSERT OR REPLACE INTO e2e_spaces (space, kind, ref_id, state, epoch, rotate_needed, created_at, updated_at) "
            "VALUES (?, 'blink', ?, 'e2e', ?, 0, ?, ?)",
            (f"blink:{blink_id}", blink_id, epoch, now, now),
        )

    def sealed_media(self, draft_id: str, *, kind="photo", data=None, poster=None, caption=None, media_type="image/webp", extra=None, expect=200, user="ana", agent=None):
        fields = {"kind": kind, "id": draft_id, "e2e": "1", "mediaType": media_type, "width": "1080", "height": "720", "epoch": "1"}
        if kind == "video":
            fields["duration"] = "9.5"
        if caption is not None:
            fields["caption"] = caption
        fields.update(extra or {})
        files = {"file": ("blink.e2e", data if data is not None else sealed_file(), "application/octet-stream")}
        if poster is not None:
            files["poster"] = ("poster.e2e", poster, "application/octet-stream")
        body, content_type = multipart(fields, files)
        headers = {"User-Agent": agent} if agent else None
        response = self.raw("/api/next/blinks/media", "POST", body, user=user, content_type=content_type, headers=headers)
        reply = json.loads(response.body) if response.body else None
        assert response.code == expect, (response.code, reply)
        return reply["blink"] if response.code == 200 else reply


class PrepareTest(E2EEBlinksTest):
    def test_prepare_fixes_the_audience_and_says_whether_the_space_is_ready(self):
        draft = self.prepare()
        assert draft["space"] == f"blink:{draft['id']}"
        # ana's audience is ben (accepted chat), and both have encryption on.
        assert draft["ready"] is True and draft["waiting"] == []
        from aird.next import keys

        state = keys.space_state(self.db, draft["space"])
        assert set(state.members) == {"ana", "ben"}

        # cleo isn't on: a blink to her can't be end to end.
        draft = self.prepare({"mode": "only", "people": ["cleo"], "tag": None, "hide": []})
        assert draft["ready"] is False and draft["waiting"] == ["cleo"]

    def test_prepare_is_off_without_the_flag(self):
        self.flags_on = {"blinks"}
        code, data = self.call("/api/next/blinks/prepare", "POST", {})
        assert (code, data["error"]) == (404, "disabled")


class SealedTextTest(E2EEBlinksTest):
    def test_sealed_text_is_stored_as_given_with_the_audience_fixed_at_prepare(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        # ana chats with dee only after preparing: the audience stays the one fixed then.
        self.chat("dee", "ana")
        blink = self.post_text(sealed("t"), id=draft["id"], audience={"mode": "chats", "hide": []})
        assert blink["id"] == draft["id"] and blink["text"] == sealed("t")
        assert blink["e2e"] is True and blink["space"] == draft["space"] and blink["epoch"] == 1
        assert self.ring_names("ben") == ["ana"] and self.ring_names("dee") == []
        stored = self.db.execute("SELECT body, e2e_epoch FROM next_blinks WHERE id = ?", (draft["id"],)).fetchone()
        assert (stored["body"], stored["e2e_epoch"]) == (sealed("t"), 1)
        assert self.db.execute("SELECT COUNT(*) FROM next_blink_drafts").fetchone()[0] == 0
        seen = self.blinks_of("ana", user="ben")[0]
        assert seen["text"] == sealed("t") and seen["e2e"] is True

    def test_plain_text_is_refused_once_the_space_is_end_to_end(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        refused = self.post_text("readable", id=draft["id"], expect=422)
        assert refused["error"] == "plain_rejected"

    def test_sealed_text_needs_an_end_to_end_space(self):
        draft = self.prepare()
        refused = self.post_text(sealed(), id=draft["id"], expect=409)
        assert refused["error"] == "not_e2e"
        # Not ready: the device posts it plain with the same id and audience.
        blink = self.post_text("plain one", id=draft["id"])
        assert blink["id"] == draft["id"] and "e2e" not in blink

    def test_an_epoch_the_space_does_not_have_is_refused(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        assert self.post_text(sealed(epoch=4), id=draft["id"], expect=400)["detail"] == "epoch"

    def test_someone_elses_or_an_unknown_draft_is_not_found(self):
        draft = self.prepare()
        assert self.post_text("hi", id=draft["id"], user="ben", expect=404)["error"] == "not_found"
        assert self.post_text("hi", id="x" * 22, expect=404)["error"] == "not_found"

    def test_the_old_android_app_is_told_to_update(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        self.post_text(sealed(), id=draft["id"])
        code, data = self.call("/api/next/blinks/list?by=ana", user="ben", headers={"User-Agent": "AirdAndroid/3.0.4"})
        assert code == 200 and data["blinks"][0]["e2e"] == "required-app-update"
        assert data["blinks"][0]["text"] == sealed()
        code, data = self.call("/api/next/blinks/list?by=ana", user="ben", headers={"User-Agent": "AirdAndroid/3.1.0 e2ee/1"})
        assert data["blinks"][0]["e2e"] is True


class SealedMediaTest(E2EEBlinksTest):
    def test_an_encrypted_photo_is_kept_as_sent_without_pillow(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        data = sealed_file(5000)
        with mock.patch("aird.next.blinks.media._picture", side_effect=AssertionError("Pillow must not run")):
            blink = self.sealed_media(draft["id"], data=data, caption=sealed("c"))
        assert blink["e2e"] is True and blink["mediaType"] == "image/webp"
        assert (blink["width"], blink["height"]) == (1080, 720) and blink["caption"] == sealed("c")
        assert self.blink_files("ana") == [f"{draft['id']}.e2e"]
        with open(os.path.join(self.home("ana"), ".aird-blinks", f"{draft['id']}.e2e"), "rb") as handle:
            assert handle.read() == data
        served = self.raw(blink["mediaUrl"], user="ben")
        assert served.code == 200 and served.body == data
        assert served.headers["Content-Type"] == "application/octet-stream"
        part = self.raw(blink["mediaUrl"], user="ben", headers={"Range": "bytes=0-95"})
        assert part.code == 206 and part.body == data[:96]
        assert self.used("ana") == len(data)

    def test_an_encrypted_video_and_poster(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        blink = self.sealed_media(draft["id"], kind="video", data=sealed_file(9000), poster=sealed_file(300), media_type="video/mp4")
        assert blink["kind"] == "video" and blink["durationMs"] == 9500 and blink["mediaType"] == "video/mp4"
        thumb = self.raw(blink["thumbUrl"], user="ben")
        assert thumb.code == 200 and thumb.headers["Content-Type"] == "application/octet-stream"

    def test_what_is_refused(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        # Not ciphertext.
        assert self.sealed_media(draft["id"], data=jpeg_bytes(), expect=400)["error"] == "bad_type"
        # A type the viewer can't show.
        assert self.sealed_media(draft["id"], media_type="text/html", expect=400)["detail"] == "mediaType"
        # A plain caption.
        assert self.sealed_media(draft["id"], caption="readable", expect=422)["error"] == "plain_rejected"
        # Plain files into an end-to-end space.
        fields = {"kind": "photo", "id": draft["id"]}
        body, content_type = multipart(fields, {"file": ("p.jpg", jpeg_bytes(), "image/jpeg")})
        response = self.raw("/api/next/blinks/media", "POST", body, content_type=content_type)
        assert response.code == 422 and json.loads(response.body)["error"] == "plain_rejected"
        assert self.blink_files("ana") == []

    def test_encrypted_files_need_an_end_to_end_space(self):
        draft = self.prepare()
        assert self.sealed_media(draft["id"], expect=409)["error"] == "not_e2e"

    def test_deleting_forgets_the_space(self):
        draft = self.prepare()
        self.make_e2e(draft["id"])
        blink = self.sealed_media(draft["id"])
        assert self.call("/api/next/blinks/delete", "POST", {"id": blink["id"]})[0] == 200
        row = self.db.execute("SELECT COUNT(*) FROM e2e_spaces WHERE space = ?", (draft["space"],)).fetchone()
        assert row[0] == 0 and self.blink_files("ana") == []


class SweepTest(E2EEBlinksTest):
    def test_old_drafts_go_with_their_spaces(self):
        from aird.next.blinks import e2ee, store

        draft = self.prepare()
        self.make_e2e(draft["id"])
        self.db.execute("UPDATE next_blink_drafts SET created_at = created_at - ?", (e2ee.DRAFT_MS + 1,))
        store.sweep(self.db)
        assert self.db.execute("SELECT COUNT(*) FROM next_blink_drafts").fetchone()[0] == 0
        assert self.db.execute("SELECT COUNT(*) FROM e2e_spaces WHERE space = ?", (draft["space"],)).fetchone()[0] == 0
        assert self.post_text("late", id=draft["id"], expect=404)["error"] == "not_found"


class FlagOffTest(BlinksHttpTest):
    def test_nothing_changes_with_the_flag_off(self):
        # A sealed-looking text is just text (and too long for a blink), an id is ignored, files go through Pillow.
        assert self.post_text(sealed() * 12, expect=400)["error"] == "too_long"
        blink = self.post_text("Morning", id="whatever-id-0000000000")
        assert blink["id"] != "whatever-id-0000000000" and "e2e" not in blink and "space" not in blink
        photo = self.post_media("photo", jpeg_bytes(), mime="image/jpeg")
        assert photo["mediaType"] == "image/webp" and "e2e" not in photo
        # e2e=1 without the flag is ignored: the upload is a plain photo again.
        body, content_type = multipart({"kind": "photo", "e2e": "1", "mediaType": "image/webp"}, {"file": ("p.jpg", jpeg_bytes(), "image/jpeg")})
        response = self.raw("/api/next/blinks/media", "POST", body, content_type=content_type)
        assert response.code == 200 and "e2e" not in json.loads(response.body)["blink"]


class ReadinessTest(E2EEBlinksTest):
    def test_who_has_not_turned_encryption_on(self):
        code, data = self.call("/api/next/blinks/ready", "POST", {})
        assert code == 200 and data == {"ready": True, "waiting": []}
        code, data = self.call("/api/next/blinks/ready", "POST", {"audience": {"mode": "only", "people": ["ben", "cleo"], "tag": None, "hide": []}})
        assert code == 200 and data["ready"] is False
        assert [w["username"] for w in data["waiting"]] == ["cleo"] and data["waiting"][0]["name"]
        # Nothing was drafted.
        assert self.db.execute("SELECT COUNT(*) FROM next_blink_drafts").fetchone()[0] == 0

    def test_off_without_the_flag(self):
        self.flags_on = {"blinks"}
        code, data = self.call("/api/next/blinks/ready", "POST", {})
        assert (code, data["error"]) == (404, "disabled")
