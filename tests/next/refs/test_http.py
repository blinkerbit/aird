"""The /api/refs routes and the /r/<word>/<name> page."""

from __future__ import annotations

import base64
import json
from unittest import mock

from aird.next.refs import access, handlers, places, registry, shares
from tests.next.refs.support import RefsHttpTest, make_list, make_poll, notifications


def failures(db):
    return db.execute("SELECT COUNT(*) FROM ref_failures").fetchone()[0]


class FlagAndAuth(RefsHttpTest):
    def test_signed_out_api_is_401(self):
        self.assertEqual(self.raw("/api/refs/resolve", "POST", {"tokens": []}, user=None).code, 401)

    def test_flag_off_is_404_disabled(self):
        self.world.flags_on.discard("references")
        data = self.call("/api/refs/resolve", "POST", {"tokens": []}, expect=404)
        self.assertEqual(data["error"], "disabled")
        self.assertEqual(self.raw("/r/list/groceries", user=None).code, 404)

    def test_writes_need_the_xsrf_header(self):
        response = self.fetch("/api/refs/resolve", method="POST", body="{}", headers={"X-Test-User": "ana"}, raise_error=False)
        self.assertEqual(response.code, 403)


class Resolve(RefsHttpTest):
    def test_resolve_in_order(self):
        groceries = make_list(self.db)
        data = self.call("/api/refs/resolve", "POST", {"tokens": [
            {"kind": "list", "name": groceries["slug"]}, {"kind": "person", "name": "ben"}, {"kind": "x"}, "junk"]}, expect=200)
        self.assertEqual([i["state"] for i in data["items"]], ["ok", "ok", "hidden", "hidden"])
        self.assertEqual(data["items"][0]["live"], {"done": 0, "total": 0})

    def test_limits(self):
        self.call("/api/refs/resolve", "POST", {"tokens": [{"kind": "person", "name": "ben"}] * 201}, expect=400)
        self.call("/api/refs/resolve", "POST", {"tokens": "x"}, expect=400)


class Names(RefsHttpTest):
    def test_minted_and_natural_names(self):
        groceries = make_list(self.db, lines=("Buy milk",))
        poll = make_poll(self.db)
        mail = self.call("/api/refs/names", "POST", {"kind": "mail", "id": "M1", "accountId": "a1", "title": "Invoice March"}, expect=200)
        self.assertTrue(mail["name"].startswith("invoice-march-") and mail["token"] == ">>" + mail["name"])
        self.assertEqual(self.call("/api/refs/names", "POST", {"kind": "mail", "id": "M1", "accountId": "a1"})["name"], mail["name"])
        self.assertEqual(self.call("/api/refs/names", "POST", {"kind": "list", "id": groceries["id"]})["token"], "$$" + groceries["slug"])
        self.assertEqual(self.call("/api/refs/names", "POST", {"kind": "poll", "id": poll["id"]})["token"], "%%" + poll["slug"])
        line = self.call("/api/refs/names", "POST", {"kind": "line", "id": groceries["items"][0]["id"]}, expect=200)
        self.assertTrue(line["token"].startswith("$$" + groceries["slug"] + "/buy-milk-"))
        self.assertEqual(self.call("/api/refs/names", "POST", {"kind": "person", "id": "BEN"})["token"], "@ben")

    def test_things_you_cant_open_have_no_name(self):
        groceries = make_list(self.db)
        self.call("/api/refs/names", "POST", {"kind": "list", "id": groceries["id"]}, user="ben", expect=404)
        self.call("/api/refs/names", "POST", {"kind": "person", "id": "eve"}, expect=404)
        self.call("/api/refs/names", "POST", {"kind": "group", "id": "chat:c1"}, expect=404)
        self.call("/api/refs/names", "POST", {"kind": "tag", "id": "999"}, expect=404)
        self.call("/api/refs/names", "POST", {"kind": "file", "id": "../x"}, expect=400)
        self.call("/api/refs/names", "POST", {"kind": "nope", "id": "x"}, expect=400)

    def test_group_names(self):
        self.world.groups = {"chat:c1": {"ana", "ben"}}
        named = self.call("/api/refs/names", "POST", {"kind": "group", "id": "chat:c1", "title": "Family"}, expect=200)
        self.assertTrue(named["token"].startswith("@@family-"))
        again = self.call("/api/refs/names", "POST", {"kind": "group", "id": "chat:c1", "title": "Family"}, user="ben")
        self.assertEqual(again["token"], named["token"], "one name for everyone in the group")
        self.call("/api/refs/names", "POST", {"kind": "group", "id": "chat:c1"}, user="cleo", expect=404)

    def test_the_groups_picker_is_the_tags_packages(self):
        from aird.next.refs import routes

        self.assertNotIn("/api/refs/groups", [pattern for pattern, _ in routes()])


class LinkedAndUses(RefsHttpTest):
    def setUp(self):
        super().setUp()
        self.world.chats["c1"] = {"ana", "ben"}
        self.groceries = make_list(self.db, private=False)

    def report(self, user="ana", **place):
        body = {"place": {"kind": places.CHAT, "id": "c1", "message": "m1", **place},
                "tokens": [{"kind": "list", "name": self.groceries["slug"]}]}
        return self.raw("/api/refs/uses", "POST", body, user=user)

    def test_report_and_linked(self):
        response = self.report()
        self.assertEqual(response.code, 200, response.body)
        self.assertEqual(json.loads(response.body)["added"], [{"kind": "list", "name": self.groceries["slug"]}])
        linked = self.call(f"/api/refs/linked?kind=list&name={self.groceries['slug']}", user="ben", expect=200)
        self.assertEqual([p["place_id"] for p in linked["places"]], ["c1"])
        self.assertEqual(self.call(f"/api/refs/linked?kind=list&name={self.groceries['slug']}", user="cleo")["places"], [])

    def test_only_people_in_the_chat_report(self):
        self.assertEqual(self.report(user="cleo").code, 403)

    def test_nobody_replaces_someone_elses_message(self):
        self.report()
        self.assertEqual(self.report(user="ben").code, 403)

    def test_only_places_the_server_cant_read(self):
        response = self.raw("/api/refs/uses", "POST", {"place": {"kind": places.LIST, "id": "x"}, "tokens": []})
        self.assertEqual(response.code, 400)

    def test_mail_audience(self):
        body = {"place": {"kind": places.MAIL, "id": "a1/M1", "title": "Plans"}, "audience": ["ben"],
                "tokens": [{"kind": "list", "name": self.groceries["slug"]}]}
        self.assertEqual(self.raw("/api/refs/uses", "POST", body).code, 200)
        linked = self.call(f"/api/refs/linked?kind=list&name={self.groceries['slug']}", user="ben")
        self.assertEqual([p["title"] for p in linked["places"]], ["Plans"])

    def test_bad_linked_query(self):
        self.call("/api/refs/linked?kind=list&name=Bad", expect=400)


class Shares(RefsHttpTest):
    def setUp(self):
        super().setUp()
        self.world.chats["c1"] = {"ana", "ben"}
        self.name = registry.mint(self.db, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice")

    def share(self, **extra):
        body = {"kind": "mail", "name": self.name, "place": {"kind": places.CHAT, "id": "c1"},
                "snapshot": {"subject": "Invoice", "text": "Pay", "attachments": [{"name": "a.txt", "size": 5, "type": "text/plain"},
                                                                                 {"name": "b.html", "size": 6, "type": "text/html"}]}}
        body.update(extra)
        return self.raw("/api/refs/shares", "POST", body)

    def test_create_read_download_delete(self):
        response = self.share(files=[{"index": 0, "data": base64.b64encode(b"hello").decode()}])
        self.assertEqual(response.code, 201, response.body)
        created = json.loads(response.body)
        sid = created["id"]
        self.assertTrue(created["share"]["snapshot"]["attachments"][0]["stored"])
        self.assertEqual(self.call(f"/api/refs/shares/{sid}", user="ben", expect=200)["snapshot"]["subject"], "Invoice")
        self.call(f"/api/refs/shares/{sid}", user="cleo", expect=404)
        got = self.raw(f"/api/refs/shares/{sid}/files/0", user="ben")
        self.assertEqual((got.code, got.body), (200, b"hello"))
        self.assertTrue(got.headers["Content-Type"].startswith("text/plain"))
        self.assertIn("sandbox", got.headers["Content-Security-Policy"])
        self.assertEqual(got.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(self.raw(f"/api/refs/shares/{sid}/files/0", user="cleo").code, 404)
        # HTML is never shown in the page: it downloads
        put = self.raw(f"/api/refs/shares/{sid}/files/1", "PUT", b"<b>x</b>")
        self.assertEqual(put.code, 200, put.body)
        html = self.raw(f"/api/refs/shares/{sid}/files/1", user="ben")
        self.assertEqual(html.headers["Content-Type"], "application/octet-stream")
        self.assertTrue(html.headers["Content-Disposition"].startswith("attachment"))
        self.assertEqual(self.raw(f"/api/refs/shares/{sid}/files/1", "PUT", b"x", user="ben").code, 404)
        self.call(f"/api/refs/shares/{sid}", "DELETE", user="ben", expect=404)
        self.assertEqual(self.call(f"/api/refs/shares/{sid}", "DELETE", expect=200), {"deleted": True})
        self.assertIsNone(shares.get(self.db, sid))

    def test_errors(self):
        self.assertEqual(self.share(snapshot=None).code, 409)
        self.assertEqual(self.share(place={"kind": places.CHAT, "id": "c9"}).code, 403)
        self.assertEqual(self.share(place={"kind": places.PERSON, "id": "ben"}).code, 400)
        self.assertEqual(self.share(files=[{"index": 0, "data": "@@@"}]).code, 400)
        self.assertEqual(self.raw("/api/refs/shares/nope").code, 404)


class Access(RefsHttpTest):
    def test_ask_always_answers_the_same(self):
        groceries = make_list(self.db)
        for name in (groceries["slug"], "no-such-list", groceries["slug"]):
            self.assertEqual(self.call("/api/refs/access", "POST", {"kind": "list", "name": name}, user="ben", expect=200),
                             {"requested": True})
        self.assertEqual(len(notifications(self.db, "ana", access.KIND)), 1)

    def test_owner_reads_and_decides(self):
        groceries = make_list(self.db)
        rid = access.ask(self.db, "ben", "list", groceries["slug"])
        self.assertEqual(self.call(f"/api/refs/access/{rid}", expect=200)["requester"], "ben")
        self.call(f"/api/refs/access/{rid}", user="ben", expect=404)
        self.call(f"/api/refs/access/{rid}", "POST", {"allow": "yes"}, expect=400)
        self.assertEqual(self.call(f"/api/refs/access/{rid}", "POST", {"allow": True}, expect=200)["state"], "allowed")

    def test_personal_allow_needs_a_snapshot_first_time(self):
        name = registry.mint(self.db, kind="event", target_id="E1", account_id="a1", owner="ana", title="Dentist")
        rid = access.ask(self.db, "ben", "event", name)
        data = self.call(f"/api/refs/access/{rid}", "POST", {"allow": True}, expect=409)
        self.assertEqual(data["detail"], "snapshot_needed")
        self.call(f"/api/refs/access/{rid}", "POST", {"allow": True, "snapshot": {"title": "Dentist", "start": "2026-12-21T10:00:00Z"}},
                  expect=200)

    def test_push_buttons(self):
        from aird.next.core import push

        groceries = make_list(self.db)
        poll = make_poll(self.db)
        allow_rid = access.ask(self.db, "ben", "list", groceries["slug"])
        deny_rid = access.ask(self.db, "ben", "poll", poll["slug"])
        allow = push.issue(self.db, "ana", "n1", access.buttons(allow_rid))
        deny = push.issue(self.db, "ana", "n2", access.buttons(deny_rid))
        # someone else can't use the owner's token
        self.assertEqual(self.raw("/api/refs/access/act", "POST", {"token": allow[0]["token"]}, user="ben").code, 410)
        self.assertEqual(self.raw("/api/refs/access/act", "POST", {"token": allow[0]["token"]}).code, 204)
        self.assertEqual(access.get(self.db, allow_rid)["state"], "allowed")
        self.assertEqual(self.raw("/api/refs/access/act", "POST", {"token": allow[1]["token"]}).code, 410, "one answer")
        self.assertEqual(self.raw("/api/refs/access/act", "POST", {"token": deny[1]["token"]}).code, 204)
        self.assertEqual(access.get(self.db, deny_rid)["state"], "denied")


class RefPage(RefsHttpTest):
    def setUp(self):
        super().setUp()
        self.groceries = make_list(self.db, title="Secret plans")
        self.served = []
        patcher = mock.patch("aird.next.shell.serve_page", lambda handler: (self.served.append(handler.request.path), handler.finish("SHELL")))
        patcher.start()
        self.addCleanup(patcher.stop)

    def page(self, path, user=None, ip="203.0.113.9"):
        return self.raw(path, user=user, headers={"Accept": "text/html", "X-Forwarded-For": ip})

    def test_signed_out_page_has_only_the_kind(self):
        response = self.page(f"/r/list/{self.groceries['slug']}")
        self.assertEqual(response.code, 200)
        body = response.body.decode()
        self.assertIn('<meta property="og:title" content="An Aird list">', body)
        self.assertNotIn("Secret", body)
        self.assertNotIn("ana", body)
        self.assertIn("noindex", body)
        self.assertIn("/login?next=%2Fr%2Flist%2F" + self.groceries["slug"], body)
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_every_kind_has_its_label(self):
        for word, label in (("person", "An Aird person"), ("meet", "An Aird meeting"), ("mail", "An Aird email")):
            body = self.page(f"/r/{word}/something").body.decode()
            self.assertIn(f'content="{label}"', body)

    def test_get_changes_nothing_but_counts_misses(self):
        before = {t: self.db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]  # noqa: S608
                  for t in ("ref_names", "ref_uses", "ref_shares", "ref_access_requests", "notifications")}
        self.page(f"/r/list/{self.groceries['slug']}")
        self.page(f"/r/list/{self.groceries['slug']}", user="ben")
        self.page(f"/r/list/{self.groceries['slug']}", user="ana")
        after = {t: self.db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in before}  # noqa: S608
        self.assertEqual(before, after)
        self.assertEqual(failures(self.db), 1, "only ben's (he can't open it) counts")
        self.assertEqual(self.world.published, [])
        self.assertEqual(self.world.notified, [])

    def test_signed_in_gets_the_app(self):
        response = self.page(f"/r/list/{self.groceries['slug']}", user="ana")
        self.assertEqual(response.body, b"SHELL")
        line = registry.mint(self.db, kind="line", target_id=self.groceries["id"] + "x", owner="", title="x")
        self.assertEqual(self.page(f"/r/line/{self.groceries['slug']}/{line}", user="ana").body, b"SHELL")
        self.assertEqual(len(self.served), 2)

    def test_misses_are_counted_signed_out(self):
        self.page("/r/list/no-such-thing")
        self.page(f"/r/list/{self.groceries['slug']}")
        self.page("/r/nonsense/x")
        self.page("/r/list/Bad%20Name")
        self.assertEqual(failures(self.db), 3)

    def test_429_after_30_misses_in_ten_minutes(self):
        for i in range(handlers.MISS_LIMIT):
            self.assertEqual(self.page(f"/r/list/miss-{i}").code, 200)
        blocked = self.page(f"/r/list/{self.groceries['slug']}")
        self.assertEqual(blocked.code, 429)
        self.assertEqual(blocked.headers["Retry-After"], str(handlers.WINDOW_S))
        self.assertEqual(self.page(f"/r/list/{self.groceries['slug']}", user="ana").code, 429, "per address, signed in or not")
        self.assertEqual(self.page(f"/r/list/{self.groceries['slug']}", ip="198.51.100.7").code, 200, "other addresses are fine")
        self.db.execute("UPDATE ref_failures SET at = at - ?", (handlers.WINDOW_S * 1000 + 1,))
        self.db.commit()
        self.assertEqual(self.page(f"/r/list/{self.groceries['slug']}").code, 200, "ten minutes later")
