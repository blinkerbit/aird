"""Blinks over HTTP: gates, audiences, posting limits, media serving with Range, viewers, mutes, delete, expiry and quota."""

from __future__ import annotations

import io
import os
from unittest import mock

from aird.plugins.access import PLUGIN_BLINKS, SCOPE_NONE, set_assignment
from tests.next.blinks.support import BlinksHttpTest, jpeg_bytes, mp4_bytes, png_bytes, webm_bytes


class GateTest(BlinksHttpTest):
    def test_signed_out_flag_off_and_plugin_off(self):
        assert self.call("/api/next/blinks/rings", user=None) == (401, {"error": "auth_required"})
        self.flags_on = set()
        code, data = self.call("/api/next/blinks/rings")
        assert (code, data["error"]) == (404, "disabled")
        self.flags_on = {"blinks"}
        set_assignment(self.db, PLUGIN_BLINKS, SCOPE_NONE)
        code, data = self.call("/api/next/blinks/rings")
        assert (code, data["error"]) == (403, "forbidden")

    def test_writes_need_the_xsrf_header(self):
        response = self.fetch(
            "/api/next/blinks/text",
            method="POST",
            body='{"text":"hi"}',
            headers={"X-Test-User": "ana", "Content-Type": "application/json"},
            raise_error=False,
        )
        assert response.code == 403

    def test_the_plugin_is_on_for_everyone_by_default(self):
        from aird import constants
        from aird.plugins.access import catalog, get_assignment

        assert constants.FEATURE_FLAGS["blinks"] is True
        assert get_assignment(None, "blinks")["scope"] == "all"
        entry = next(item for item in catalog() if item["id"] == "blinks")
        assert entry["flag"] == "blinks" and entry["audience"] == "user" and entry["href"] == "/blinks"


class AudienceTest(BlinksHttpTest):
    def test_people_i_chat_with_is_the_default(self):
        blink = self.post_text("Morning")
        assert blink["audience"] == {"mode": "chats", "people": [], "tag": None, "hide": []}
        # Ben accepted Ana's chat; Cleo hasn't yet; Dee and Eve share nothing with her.
        assert self.ring_names("ben") == ["ana"]
        assert self.ring_names("cleo") == [] and self.ring_names("dee") == [] and self.ring_names("eve") == []
        assert self.told() == {"ana", "ben"}
        # Someone who isn't in the audience sees an empty list, never the blink.
        assert self.blinks_of("ana", user="eve") == []
        assert self.view(blink["id"], "eve", expect=404)["error"] == "not_found"

    def test_hide_from(self):
        self.chat("dee", "ana")
        self.post_text("Not for Ben", audience={"mode": "chats", "hide": ["ben"]})
        assert self.ring_names("ben") == [] and self.ring_names("dee") == ["ana"]

    def test_only_people_and_tags(self):
        from aird.db.user_tags import create_tag

        self.post_text("For Cleo", audience={"mode": "only", "people": ["CLEO"]})
        assert self.ring_names("cleo") == ["ana"] and self.ring_names("ben") == []
        mine = create_tag(self.db, owner_username="ana", name="Family", members=["dee", "eve"])
        blink = self.post_text("Family", audience={"mode": "only", "tag": mine["id"], "hide": ["eve"]})
        assert blink["audience"] == {"mode": "only", "people": [], "tag": mine["id"], "hide": ["eve"]}
        assert self.ring_names("dee") == ["ana"] and self.ring_names("eve") == []
        # Ben is in the chats audience of neither: two blinks of Ana, Cleo sees one.
        assert [b["text"] for b in self.blinks_of("ana", user="cleo")] == ["For Cleo"]

    def test_refused_audiences(self):
        from aird.db.user_tags import create_tag

        theirs = create_tag(self.db, owner_username="ben", name="Ben's", members=["ana"])
        cases = [
            ({"mode": "everyone"}, "mode"),
            ({"mode": "only"}, "people"),
            ({"mode": "only", "people": ["nobody"]}, "people"),
            ({"mode": "only", "tag": theirs["id"]}, "tag"),
            ({"mode": "only", "tag": "1"}, "tag"),
            ("chats", "audience"),
        ]
        for audience, field in cases:
            data = self.post_text("x", audience=audience, expect=400)
            assert (data["error"], data["detail"]) == ("bad_audience", field), audience
        assert self.rings()["me"] is None

    def test_the_last_choice_becomes_the_default(self):
        code, data = self.call("/api/next/blinks/audience")
        assert code == 200 and data["audience"]["mode"] == "chats"
        assert [p["username"] for p in data["chats"]] == ["ben"] and data["tags"] == []
        self.post_text("Only Cleo", audience={"mode": "only", "people": ["cleo"], "hide": ["nobody"]})
        code, data = self.call("/api/next/blinks/audience")
        assert data["audience"] == {"mode": "only", "people": ["cleo"], "tag": None, "hide": []}
        # Posting without an audience uses it.
        self.post_text("Again")
        assert len(self.blinks_of("ana", user="cleo")) == 2 and self.blinks_of("ana", user="ben") == []
        code, data = self.call("/api/next/blinks/audience", "POST", {"audience": {"mode": "chats"}})
        assert code == 200 and data["audience"]["mode"] == "chats"
        assert self.call("/api/next/blinks/audience", "POST", {"audience": {"mode": "all"}})[1]["error"] == "bad_audience"


class PostingTest(BlinksHttpTest):
    def test_text_limits(self):
        assert self.post_text("x" * 300, bg=7, font=2)["text"] == "x" * 300
        assert self.post_text("x" * 301, expect=400)["error"] == "too_long"
        assert self.post_text("   ", expect=400)["detail"] == "text"
        assert self.post_text("hi", bg=8, expect=400)["detail"] == "bg"
        assert self.post_text("hi", font=3, expect=400)["detail"] == "font"
        assert self.post_text("hi", bg=True, expect=400)["detail"] == "bg"

    def test_a_photo_is_kept_only_as_a_small_webp_without_exif(self):
        from PIL import Image

        original = jpeg_bytes((3000, 2000))
        assert b"PhoneMaker" in original
        blink = self.post_media("photo", original, filename="IMG_1.jpg", mime="image/jpeg", caption="  Sunset  ")
        assert blink["kind"] == "photo" and blink["caption"] == "Sunset" and blink["mediaType"] == "image/webp"
        assert (blink["width"], blink["height"]) == (1080, 720)
        assert self.blink_files("ana") == [f"{blink['id']}.webp"]
        stored = open(os.path.join(self.home("ana"), ".aird-blinks", f"{blink['id']}.webp"), "rb").read()
        assert b"PhoneMaker" not in stored and b"Exif" not in stored
        with Image.open(io.BytesIO(stored)) as picture:
            assert picture.format == "WEBP" and max(picture.size) == 1080
            assert not dict(picture.getexif())
        code, served = self.call(blink["mediaUrl"], user="ben")
        assert code == 200 and served == stored

    def test_photo_type_and_size_limits(self):
        from aird.next.blinks import media

        assert media.PHOTO_MAX_BYTES == 15 * 1024 * 1024 and media.VIDEO_MAX_BYTES == 60 * 1024 * 1024
        assert self.post_media("photo", png_bytes(), mime="image/png")["width"] == 64
        refused = self.post_media("photo", b"GIF89a not really", mime="image/gif", expect=400)
        assert (refused["error"], refused["detail"]) == ("bad_type", "file")
        with mock.patch.object(media, "PHOTO_MAX_BYTES", 1000):
            refused = self.post_media("photo", jpeg_bytes((200, 200)), mime="image/jpeg", expect=413)
        assert (refused["error"], refused["detail"]) == ("too_large", "file")
        assert self.post_media("photo", jpeg_bytes(), caption="c" * 201, expect=400)["error"] == "too_long"
        assert self.post_media("sticker", jpeg_bytes(), expect=400)["detail"] == "kind"
        # Nothing refused stays on disk.
        assert len(self.blink_files("ana")) == 1

    def test_videos_are_kept_as_uploaded_and_checked_by_their_bytes(self):
        clip = mp4_bytes(200_000)
        blink = self.post_video(clip, caption="Goal!")
        assert blink["kind"] == "video" and blink["mediaType"] == "video/mp4" and blink["durationMs"] == 12500
        assert blink["thumbUrl"].endswith(f"/thumb/{blink['id']}") and (blink["width"], blink["height"]) == (640, 360)
        assert sorted(self.blink_files("ana")) == sorted([f"{blink['id']}.mp4", f"{blink['id']}-poster.webp"])
        assert self.call(blink["mediaUrl"], user="ben")[1] == clip
        assert self.post_video(mp4_bytes(brand=b"qt  "), filename="a.mov")["mediaType"] == "video/quicktime"
        assert self.post_video(webm_bytes(), filename="a.webm")["mediaType"] == "video/webm"
        # The name and the browser's type don't count: these bytes are a PNG.
        refused = self.post_video(png_bytes(), filename="clip.mp4", mime="video/mp4", expect=400)
        assert (refused["error"], refused["detail"]) == ("bad_type", "file")
        assert self.post_video(mp4_bytes(brand=b"M4A "), expect=400)["error"] == "bad_type"
        assert self.post_video(duration="61.5", expect=400)["error"] == "too_long"
        assert self.post_video(duration="0", expect=400)["detail"] == "duration"
        assert self.post_video(duration="soon", expect=400)["detail"] == "duration"
        assert self.post_media("video", mp4_bytes(), duration="5", expect=400)["detail"] == "poster"
        assert self.post_video(poster=b"not a picture", expect=400)["detail"] == "poster"
        assert self.post_video(poster=png_bytes(), expect=400)["detail"] == "poster"

    def test_video_size_limit_and_request_size(self):
        from aird.next.blinks import handlers, media

        with mock.patch.object(media, "VIDEO_MAX_BYTES", 10_000):
            assert self.post_video(mp4_bytes(20_000), expect=413)["error"] == "too_large"
        with mock.patch.object(handlers.MediaPostHandler, "max_body_bytes", 5_000):
            refused = self.post_video(mp4_bytes(20_000), expect=413)
        assert refused["error"] == "too_large"
        assert self.blink_files("ana") == []

    def test_too_many_live_blinks(self):
        from aird.next.blinks import store

        with mock.patch.object(store, "MAX_LIVE", 2):
            self.post_text("one")
            self.post_text("two")
            assert self.post_text("three", expect=429)["error"] == "too_many"


class ServingTest(BlinksHttpTest):
    def test_media_is_for_the_poster_and_the_audience_only(self):
        blink = self.post_video(mp4_bytes(10_000))
        for user in ("ana", "ben"):
            assert self.raw(blink["mediaUrl"], user=user).code == 200
            assert self.raw(blink["thumbUrl"], user=user).code == 200
        for user in ("cleo", "eve"):
            for url in (blink["mediaUrl"], blink["thumbUrl"]):
                response = self.raw(url, user=user)
                assert response.code == 404 and b"not_found" in response.body, (user, url)
        assert self.raw(blink["mediaUrl"], user=None).code == 401
        assert self.raw("/api/next/blinks/media/AAAAAAAAAAAAAAAAAAAAAA", user="ana").code == 404

    def test_headers_and_ranges(self):
        clip = mp4_bytes(100_000)
        blink = self.post_video(clip)
        full = self.raw(blink["mediaUrl"], user="ben")
        assert full.code == 200 and full.body == clip
        assert full.headers["Content-Type"] == "video/mp4" and full.headers["Accept-Ranges"] == "bytes"
        assert full.headers["Cache-Control"].startswith("private") and full.headers["X-Content-Type-Options"] == "nosniff"
        assert full.headers["Content-Length"] == str(len(clip))

        part = self.raw(blink["mediaUrl"], user="ben", headers={"Range": "bytes=1000-1999"})
        assert part.code == 206 and part.body == clip[1000:2000]
        assert part.headers["Content-Range"] == f"bytes 1000-1999/{len(clip)}" and part.headers["Content-Length"] == "1000"
        tail = self.raw(blink["mediaUrl"], user="ben", headers={"Range": "bytes=-10"})
        assert tail.code == 206 and tail.body == clip[-10:]
        rest = self.raw(blink["mediaUrl"], user="ben", headers={"Range": "bytes=99990-"})
        assert rest.code == 206 and rest.body == clip[99990:]
        past = self.raw(blink["mediaUrl"], user="ben", headers={"Range": f"bytes={len(clip)}-"})
        assert past.code == 416 and past.headers["Content-Range"] == f"bytes */{len(clip)}"
        head = self.raw(blink["mediaUrl"], "HEAD", user="ben")
        assert head.code == 200 and head.body == b"" and head.headers["Content-Length"] == str(len(clip))

        thumb = self.raw(blink["thumbUrl"], user="ben")
        assert thumb.code == 200 and thumb.headers["Content-Type"] == "image/webp" and thumb.body[8:12] == b"WEBP"


class ViewersTest(BlinksHttpTest):
    def test_views_are_recorded_once_and_only_the_poster_sees_who(self):
        self.chat("ana", "dee")
        blink = self.post_text("Seen?")
        self.told()
        assert self.view(blink["id"], "ben")["first"] is True
        assert self.told() == {"ben", "ana"}
        assert self.view(blink["id"], "ben")["first"] is False
        assert self.told() == set()
        self.view(blink["id"], "dee")
        # Ana viewing her own blink records nothing.
        assert self.view(blink["id"], "ana")["first"] is False

        code, data = self.call(f"/api/next/blinks/viewers?id={blink['id']}")
        assert code == 200 and data["count"] == 2
        assert sorted(v["username"] for v in data["viewers"]) == ["ben", "dee"]
        assert all(isinstance(v["at"], int) for v in data["viewers"])
        for user in ("ben", "dee", "eve"):
            code, data = self.call(f"/api/next/blinks/viewers?id={blink['id']}", user=user)
            assert (code, data["error"]) == (404, "not_found"), user

        # Viewers see whether they saw it, never counts or the audience.
        seen = self.blinks_of("ana", user="ben")[0]
        assert seen["seen"] is True and "views" not in seen and "audience" not in seen
        assert self.blinks_of("ana")[0]["views"] == 2
        assert self.rings()["me"]["views"] == 2
        assert self.rings("ben")["rings"][0]["seenAll"] is True


class RingsTest(BlinksHttpTest):
    def test_order_unseen_first_then_seen_then_muted(self):
        from aird.next.blinks import store

        for name in ("ben", "cleo", "dee"):
            self.post_text(f"From {name}", user=name, audience={"mode": "only", "people": ["ana"]})
        # Newest first in each group: posted ben, cleo, dee (dee newest).
        self.db.execute("UPDATE next_blinks SET created_at = created_at - 3000 WHERE poster = 'ben'")
        self.db.execute("UPDATE next_blinks SET created_at = created_at - 2000 WHERE poster = 'cleo'")
        assert self.ring_names() == ["dee", "cleo", "ben"]
        cleo = self.blinks_of("cleo")[0]
        self.view(cleo["id"], "ana")
        assert self.ring_names() == ["dee", "ben", "cleo"]
        code, data = self.call("/api/next/blinks/mute", "POST", {"username": "dee", "muted": True})
        assert code == 200 and data == {"username": "dee", "muted": True}
        rings = self.rings()["rings"]
        assert [r["username"] for r in rings] == ["ben", "cleo", "dee"]
        assert [(r["seenAll"], r["muted"]) for r in rings] == [(False, False), (True, False), (False, True)]
        assert self.call("/api/next/blinks/muted")[1] == {"usernames": ["dee"]}
        assert self.blinks_of("dee")[0]["seen"] is False
        self.call("/api/next/blinks/mute", "POST", {"username": "dee", "muted": False})
        assert self.ring_names()[0] == "dee"
        assert self.call("/api/next/blinks/mute", "POST", {"username": "ana", "muted": True})[0] == 400
        assert self.call("/api/next/blinks/mute", "POST", {"username": "nobody", "muted": True})[0] == 404
        assert self.call("/api/next/blinks/mute", "POST", {"username": "ben", "muted": "yes"})[0] == 400
        # The same order as the server's sort key.
        assert sorted(rings, key=store.ring_order) == rings

    def test_own_ring_and_the_state(self):
        assert self.rings()["me"] is None
        before = self.rings()["state"]
        self.post_text("one")
        self.post_text("two")
        mine = self.rings()
        assert mine["me"]["count"] == 2 and mine["me"]["mine"] is True and mine["state"] != before
        assert [b["text"] for b in self.blinks_of("ana")] == ["one", "two"]


class DeleteAndExpiryTest(BlinksHttpTest):
    def test_the_poster_deletes_early_and_gets_the_bytes_back(self):
        self.set_quota("ana", 50 * 1024 * 1024)
        blink = self.post_video(mp4_bytes(30_000))
        used = self.used("ana")
        assert used > 30_000 and len(self.blink_files("ana")) == 2
        self.view(blink["id"], "ben")
        self.told()
        for user in ("ben", "eve"):
            assert self.call("/api/next/blinks/delete", "POST", {"id": blink["id"]}, user=user)[0] == 404
        assert self.call("/api/next/blinks/delete", "POST", {"id": blink["id"]}) == (200, {"id": blink["id"], "deleted": True})
        assert self.told() == {"ana", "ben"}
        assert self.used("ana") == 0 and self.blink_files("ana") == []
        assert self.raw(blink["mediaUrl"]).code == 404
        assert self.db.execute("SELECT COUNT(*) FROM next_blink_views").fetchone()[0] == 0
        assert self.call("/api/next/blinks/delete", "POST", {"id": blink["id"]})[0] == 404

    def test_quota_is_checked(self):
        self.set_quota("ana", 1000, used=900)
        refused = self.post_media("photo", jpeg_bytes(), mime="image/jpeg", expect=413)
        assert refused["error"] == "quota_exceeded"
        assert self.blink_files("ana") == [] and self.used("ana") == 900
        # With quotas off the bytes are still counted, so usage stays known, but nothing is refused
        # (aird/db/quota.py reserve_user_bytes, enforce=False); deleting gives them back.
        self.flags_on = {"blinks"}
        blink = self.post_media("photo", jpeg_bytes(), mime="image/jpeg")
        assert self.used("ana") > 1000
        self.call("/api/next/blinks/delete", "POST", {"id": blink["id"]})
        assert self.used("ana") == 900

    def test_expired_blinks_never_show_and_the_sweep_removes_them(self):
        from aird.next.blinks import store

        self.set_quota("ana", None)
        old = self.post_video(mp4_bytes(20_000))
        fresh = self.post_text("still here")
        self.view(old["id"], "ben")
        used = self.used("ana")
        assert used > 20_000
        self.db.execute(
            "UPDATE next_blinks SET created_at = created_at - ?, expires_at = expires_at - ? WHERE id = ?",
            (store.LIFETIME_MS + 1000, store.LIFETIME_MS + 1000, old["id"]),
        )
        # Before the sweep: gone from every answer.
        assert [b["id"] for b in self.blinks_of("ana", user="ben")] == [fresh["id"]]
        assert self.rings()["me"]["count"] == 1
        assert self.raw(old["mediaUrl"], user="ben").code == 404
        assert self.view(old["id"], "ben", expect=404)["error"] == "not_found"
        assert self.call(f"/api/next/blinks/viewers?id={old['id']}")[0] == 404
        assert self.call("/api/next/blinks/delete", "POST", {"id": old["id"]})[0] == 404
        self.told()

        assert store.sweep() == 1
        assert self.told() == {"ana", "ben"}
        assert self.db.execute("SELECT id FROM next_blinks").fetchall()[0][0] == fresh["id"]
        assert self.db.execute("SELECT COUNT(*) FROM next_blink_views").fetchone()[0] == 0
        assert self.db.execute("SELECT COUNT(*) FROM next_blink_audience WHERE blink_id = ?", (old["id"],)).fetchone()[0] == 0
        assert self.blink_files("ana") == [] and self.used("ana") == 0
        assert store.sweep() == 0

    def test_the_sweep_job(self):
        import asyncio

        from aird.next import blinks
        from aird.next.jobs import run_once

        (job,) = blinks.jobs()
        assert (job.name, job.flag, job.interval_s) == ("blinks.sweep", "blinks", 300)
        with mock.patch("aird.next.blinks.store.sweep") as sweep:
            assert asyncio.run(run_once(job)) is True
        sweep.assert_called_once()
