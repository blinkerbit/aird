"""Mail's automatic tags (newsletter, invite, mentions-me, email-attachment) and @mentions in mail."""

from __future__ import annotations

import asyncio
from contextlib import contextmanager

import pytest

from aird.next import flags
from aird.next import live as next_live
from aird.next.mail import autotags, gateway, live, timers
from aird.next.tags import auto
from tests.next.mail.conftest import Server, add_person, check
from tests.next.mail.fake_stalwart import JmapWorld
from tests.next.mail.test_live import LOGIN, until

ANA = "ana@mailserver.test"
BEN = {"name": "Ben", "email": "ben@mailserver.test"}


# -- what holds for one message ---------------------------------------------------


def test_newsletter_and_invite_rules():
    assert autotags.rules_for({"header:List-Unsubscribe": "<mailto:u@x>"}, []) == ["newsletter"]
    assert autotags.rules_for({"header:List-Id": " Team <team.lists.example> "}, []) == ["newsletter"]
    assert autotags.rules_for({"header:List-Id": "  ", "header:List-Unsubscribe": None}, []) == []
    assert autotags.rules_for({"attachments": [{"type": "text/calendar; method=REQUEST"}]}, []) == ["invite"]
    assert autotags.rules_for({"attachments": [{"type": "application/octet-stream", "name": "Meeting.ICS"}]}, []) == ["invite"]
    assert autotags.rules_for({"attachments": [{"type": "application/pdf", "name": "a.pdf"}, "junk"]}, []) == []


@pytest.mark.parametrize("email, expected", [
    ({"to": [{"email": ANA}], "header:X-Aird-Mentions:asAddresses": [{"email": "ANA@mailserver.test"}]}, True),
    ({"cc": [{"email": ANA}], "header:X-Aird-Mentions:asAddresses": [{"email": ANA}]}, True),
    # Named, but no longer on To or Cc (moved to Bcc, or removed).
    ({"to": [{"email": "cy@x.test"}], "bcc": [{"email": ANA}], "header:X-Aird-Mentions:asAddresses": [{"email": ANA}]}, False),
    ({"to": [{"email": ANA}], "header:X-Aird-Mentions:asAddresses": [{"email": "cy@x.test"}]}, False),
    ({"to": [{"email": ANA}], "header:X-Aird-Mentions:asAddresses": None}, False),
    ({"to": [{"email": ANA}]}, False),
])
def test_mentions_need_the_header_and_to_or_cc(email, expected):
    assert autotags.mentions(email, {ANA}) is expected
    assert ("mentions-me" in autotags.rules_for(email, {ANA})) is expected


def test_submitted_ids_and_matching():
    body = {"methodCalls": [
        ["Email/set", {"accountId": "g", "create": {"d": {}}}, "0"],
        ["EmailSubmission/set", {"accountId": "g", "create": {"s": {"emailId": "M1"}, "t": {"emailId": "#d"}}}, "1"],
    ]}
    assert autotags.submitted_ids(body) == [("g", "M1")]
    pending = [{"blobId": "B1", "path": "Docs/a.pdf", "name": "a.pdf", "size": 10},
               {"blobId": "B2", "path": "Old/a.pdf", "name": "a.pdf", "size": 10},
               {"blobId": "B3", "path": "Docs/b.png", "name": "b.png", "size": 5}]
    parts = [{"name": "a.pdf", "size": 10}, {"name": "b.png", "size": 6}, {"name": "a.pdf", "size": 10}, None]
    assert [row["blobId"] for row in autotags.match_attached(parts, pending)] == ["B1", "B2"]


# -- at delivery (the live bridge) -------------------------------------------------


class Env:
    def __init__(self, conn, fake, monkeypatch, pushes):
        self.conn = conn
        self.fake = fake
        self.world = JmapWorld()
        fake.world = self.world
        self.world.add_mailbox("g", "inbox", "inbox", unread=1)
        self.world.add_mailbox("g", "junk", "junk")
        self.world.add_mailbox("g", "sent", "sent")
        self.world.add_mailbox("g", "work", None, "Work")
        self.world.add_mailbox("j", "teaminbox", "inbox")
        self.sent: list[tuple[str, dict]] = []
        self.pushes = pushes
        self.prefs: dict[str, dict] = {}
        next_live.set_transport(lambda username, payload: self.sent.append((username, payload)))
        monkeypatch.setattr(live, "BACKOFF_BASE_S", 0.05)
        monkeypatch.setattr(live, "WATCH_EVERY_S", 0.05)
        monkeypatch.setattr(live, "START_SPREAD_S", 0.0)

        @contextmanager
        def database():
            yield conn

        monkeypatch.setattr(autotags, "database", database)
        from aird.next.notifications import store

        store.ensure_schema(conn)
        self.bridge = live.Bridge(wanted=lambda: ["ana"], prefs=lambda u: self.prefs.get(u), rand=lambda: 0.0)

    def of_type(self, kind):
        return [p for _, p in self.sent if p["type"] == kind]

    def keyword_sets(self):
        return [args for name, args in self.world.calls if name == "Email/set" and args.get("update")]

    def feed(self, kind="mention"):
        return self.conn.execute(
            "SELECT title, body, url, group_key, actors_json FROM notifications WHERE username = 'ana' AND kind = ?",
            (kind,),
        ).fetchall()

    async def open(self):
        await self.bridge.reconcile()
        await until(lambda: self.bridge.streams.get("ana") and self.bridge.streams["ana"].state == "open"
                    and LOGIN in self.fake.events, message="stream open")

    async def deliver(self, account="g"):
        self.fake.push_state(LOGIN, account, "Email", "EmailDelivery")
        await until(lambda: self.of_type("live_state"), message="live_state")

    def close(self):
        self.bridge.stop_all()
        next_live.set_transport(None)


@pytest.fixture
async def env(conn, stalwart, flags_on, monkeypatch, pushes):
    flags_on.add(flags.REFERENCES)
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "mailserver.test")
    add_person(conn, stalwart, "ana", account="g", shared={"j": "team"})
    conn.execute("INSERT OR IGNORE INTO users (username, password_hash, role, active, created_at) "
                 "VALUES ('ben', '', 'user', 1, '')")
    conn.commit()
    found = Env(conn, stalwart, monkeypatch, pushes)
    yield found
    found.close()
    await asyncio.sleep(0)


def _tags(conn, keys):
    return auto.state_tags_for(conn, "ana", "mail", keys)


async def test_newsletters_and_invites_are_tagged_with_keywords(env):
    await env.open()
    env.world.add_email("g", "N1", mailboxIds={"inbox": True}, subject="Weekly",
                        **{"header:List-Unsubscribe": "<https://news.example/u>", "header:List-Id": None})
    env.world.add_email("g", "I1", mailboxIds={"work": True}, subject="Planning",
                        attachments=[{"partId": "2", "type": "text/calendar", "name": "invite.ics", "size": 300}])
    env.world.add_email("g", "P1", mailboxIds={"inbox": True}, subject="Plain")
    await env.deliver()
    await until(lambda: env.keyword_sets(), message="keywords set")
    (update,) = env.keyword_sets()
    assert update["accountId"] == "g"
    assert update["update"] == {"N1": {"keywords/$aird-newsletter": True}, "I1": {"keywords/$aird-invite": True}}
    assert env.world.accounts["g"]["emails"]["N1"]["keywords"] == {"$aird-newsletter": True}
    assert _tags(env.conn, ["g/N1", "g/I1", "g/P1"]) == {"g/N1": ["newsletter"], "g/I1": ["invite"], "g/P1": []}
    origin = env.conn.execute(
        "SELECT origin_json FROM user_tag_auto WHERE kind = 'mail' AND resource_key = 'g/N1'").fetchone()[0]
    assert '"kind": "mail.email"' in origin and '"url": "/mail?account=g&email=N1"' in origin
    # The bridge asked for what it needs to tell.
    get = next(args for name, args in env.world.calls if name == "Email/get" and "properties" in args
               and "header:X-Aird-Mentions:asAddresses" in args["properties"])
    assert {"header:List-Unsubscribe", "header:List-Id", "attachments", "to", "cc"} <= set(get["properties"])
    assert "type" in get["bodyProperties"]


async def test_tags_switched_off_are_recorded_without_keywords(env):
    auto.set_off(env.conn, "ana", "newsletter", True)
    await env.open()
    env.world.add_email("g", "N2", mailboxIds={"inbox": True}, **{"header:List-Id": "<x.example>"})
    await env.deliver()
    await until(lambda: env.of_type("notify"), message="notify")
    await asyncio.sleep(0.1)
    assert env.keyword_sets() == []
    assert env.conn.execute(
        "SELECT COUNT(*) FROM user_tag_auto WHERE kind = 'mail' AND resource_key = 'g/N2'").fetchone()[0] == 1
    # Switching it on again shows it on past mail too (the record was kept).
    auto.set_off(env.conn, "ana", "newsletter", False)
    assert _tags(env.conn, ["g/N2"]) == {"g/N2": ["newsletter"]}


async def test_shared_mailboxes_get_no_keywords(env):
    await env.open()
    env.world.add_email("j", "S1", mailboxIds={"teaminbox": True}, **{"header:List-Unsubscribe": "<mailto:u@x>"})
    await env.deliver("j")
    await until(lambda: env.conn.execute(
        "SELECT COUNT(*) FROM user_tag_auto WHERE kind = 'mail' AND resource_key = 'j/S1'").fetchone()[0] == 1,
        message="tag recorded")
    await asyncio.sleep(0.1)
    assert env.keyword_sets() == []


async def test_own_copies_and_drafts_are_not_tagged(env):
    await env.open()
    env.world.add_email("g", "D1", mailboxIds={"inbox": True}, keywords={"$draft": True},
                        **{"header:List-Id": "<x.example>"})
    env.world.add_email("g", "C1", mailboxIds={"sent": True}, **{"header:List-Id": "<x.example>"})
    await env.deliver()
    await asyncio.sleep(0.2)
    assert env.keyword_sets() == []
    assert env.conn.execute("SELECT COUNT(*) FROM user_tag_auto WHERE kind = 'mail'").fetchone()[0] == 0


def _mention(email_id, **extra):
    return {"mailboxIds": {"inbox": True}, "subject": "Lunch?", "preview": "Are you free at one",
            "from": [BEN], "to": [{"email": ANA}], "header:X-Aird-Mentions:asAddresses": [{"name": "Ana", "email": ANA}],
            **extra}


async def test_a_mention_is_announced_tagged_and_kept_in_notifications(env):
    await env.open()
    env.world.add_email("g", "M1", **_mention("M1"))
    await env.deliver()
    await until(lambda: env.pushes and env.feed(), message="alert and feed")
    note = check("Notify", env.of_type("notify")[0])
    assert note["kind"] == "mail.new" and note["title"] == "Ben mentioned you: Lunch?"
    assert note["body"] == "Are you free at one" and note["url"] == "/mail?account=g&email=M1"
    assert note["entity"]["id"] == "M1"
    (push,) = env.pushes
    assert push["payload"]["title"] == "Ben mentioned you: Lunch?"
    ((title, body, url, group, actors),) = env.feed()
    assert title == "Ben mentioned you: Lunch?" and body == "Are you free at one"
    assert url == "/mail?account=g&email=M1" and group == "mention:mail.email:g/M1"
    assert actors == '["ben"]'
    assert env.world.accounts["g"]["emails"]["M1"]["keywords"] == {"$aird-mentions-me": True}
    assert _tags(env.conn, ["g/M1"]) == {"g/M1": ["mentions-me"]}


async def test_a_mention_outside_the_inbox_still_alerts_but_not_in_junk(env):
    await env.open()
    env.world.add_email("g", "M2", **_mention("M2", mailboxIds={"work": True}))
    env.world.add_email("g", "M3", **_mention("M3", mailboxIds={"junk": True}))
    await env.deliver()
    await until(lambda: env.of_type("notify"), message="notify")
    await asyncio.sleep(0.1)
    assert [n["entity"]["id"] for n in env.of_type("notify")] == ["M2"]
    assert [row[3] for row in env.feed()] == ["mention:mail.email:g/M2"]
    # Junk isn't a mention for the tag either (anyone can write the header).
    assert _tags(env.conn, ["g/M2", "g/M3"]) == {"g/M2": ["mentions-me"], "g/M3": []}


async def test_a_mention_with_mail_alerts_off_still_reaches_notifications(env):
    env.prefs["ana"] = {"mail": False}
    await env.open()
    env.world.add_email("g", "M4", **_mention("M4"))
    await env.deliver()
    await until(lambda: env.feed(), message="feed")
    await asyncio.sleep(0.1)
    assert env.of_type("notify") == []
    assert env.world.accounts["g"]["emails"]["M4"]["keywords"] == {"$aird-mentions-me": True}


async def test_bcc_or_someone_else_is_no_mention(env):
    await env.open()
    env.world.add_email("g", "M5", **_mention("M5", to=[{"email": "cy@x.test"}], bcc=[{"email": ANA}]))
    await env.deliver()
    await until(lambda: env.of_type("notify"), message="notify")
    await asyncio.sleep(0.1)
    (note,) = env.of_type("notify")
    assert note["title"] == "Ben"
    assert env.feed() == [] and env.keyword_sets() == []


async def test_mentions_follow_the_references_flag(env, flags_on):
    flags_on.discard(flags.REFERENCES)
    await env.open()
    env.world.add_email("g", "M6", **_mention("M6"))
    await env.deliver()
    await until(lambda: env.of_type("notify"), message="notify")
    await asyncio.sleep(0.1)
    assert env.of_type("notify")[0]["title"] == "Ben"
    assert env.feed() == []
    # The automatic tag doesn't depend on references.
    assert env.world.accounts["g"]["emails"]["M6"]["keywords"] == {"$aird-mentions-me": True}


async def test_identities_count_as_your_addresses(env):
    env.world.account("g")["identities"]["id1"] = {"id": "id1", "email": "ana.alias@mailserver.test"}
    await env.open()
    env.world.add_email("g", "M7", **_mention("M7", to=[{"email": "ana.alias@mailserver.test"}],
                                               **{"header:X-Aird-Mentions:asAddresses": [{"email": "ana.alias@mailserver.test"}]}))
    await env.deliver()
    await until(lambda: env.feed(), message="feed")
    assert env.of_type("notify")[0]["title"] == "Ben mentioned you: Lunch?"


async def test_many_new_messages_batch_but_mentions_stand_alone(env):
    await env.open()
    for n in range(5):
        env.world.add_email("g", f"B{n}", mailboxIds={"inbox": True})
    env.world.add_email("g", "M8", **_mention("M8"))
    await env.deliver()
    await until(lambda: len(env.of_type("notify")) >= 2, message="two notices")
    titles = sorted(n["title"] for n in env.of_type("notify"))
    assert titles == ["5 new messages", "Ben mentioned you: Lunch?"]


# -- files attached from Files, and attachments saved into Files ----------------------


class Quota:
    def __init__(self) -> None:
        self.used = 0

    def reserve_bytes(self, conn, username, delta, enforce=True):
        self.used += delta
        return True

    def update_used_bytes(self, conn, username, delta):
        self.used += delta


class Audit:
    def log(self, conn, action, **kwargs):
        pass


@pytest.fixture
async def fs(conn, stalwart, flags_on, tmp_path, monkeypatch):
    import aird.constants as constants_module
    from aird.next.mail import files

    monkeypatch.setattr(constants_module, "MULTI_USER", True)
    monkeypatch.setattr(constants_module, "ROOT_DIR", str(tmp_path))
    feature = {"file_upload": True, "file_download": True, "storage_quotas": False}
    monkeypatch.setattr("aird.utils.util.get_current_feature_flags", lambda: feature)
    monkeypatch.setattr(autotags, "AFTER_SEND_DELAY_S", 0.0)
    add_person(conn, stalwart, "ana", account="g")
    home = tmp_path / "ana" / "data"
    (home / "Docs").mkdir(parents=True)
    (home / "Docs" / "report.pdf").write_bytes(b"%PDF-1.7 report")
    server = Server(files.routes() + gateway.routes(), conn,
                    services={"quota_service": Quota(), "audit_service": Audit()})
    server.home, server.fake, server.conn = home, stalwart, conn
    yield server
    server.close()


def _file_tags(conn, paths):
    return auto.state_tags_for(conn, "ana", "file", paths)


async def test_saving_an_attachment_tags_it_with_where_it_came_from(fs):
    fs.fake.blobs["B9"] = b"%PDF-1.4 invoice"
    body = {"accountId": "g", "blobId": "B9", "name": "invoice.pdf", "emailId": "M1", "subject": "March invoice"}
    response, data = await fs.call("/api/mail/files/save", "POST", body)
    assert response.code == 201, response.body
    assert data["path"] == "Mail attachments/invoice.pdf"
    assert "email-attachment" in _file_tags(fs.conn, [data["path"]])[data["path"]]
    origin = fs.conn.execute("SELECT origin_json FROM user_tag_auto WHERE kind = 'file'").fetchone()[0]
    assert '"title": "March invoice"' in origin and '"accountId": "g"' in origin
    # Without an emailId (a large attachment kept in Files) there is no mail to come from.
    fs.fake.blobs["B10"] = b"data"
    response, data = await fs.call("/api/mail/files/save", "POST", {"accountId": "g", "blobId": "B10", "name": "big.pdf"})
    assert response.code == 201
    assert "email-attachment" not in _file_tags(fs.conn, [data["path"]])[data["path"]]
    response, data = await fs.call("/api/mail/files/save", "POST", {**body, "emailId": "../x"})
    assert response.code == 400


async def test_a_file_attached_from_files_is_tagged_once_sent(fs):
    response, attached = await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    assert response.code == 201
    assert autotags.pending_attached(fs.conn, "ana", "g")[0]["path"] == "Docs/report.pdf"
    world = JmapWorld()
    fs.fake.world = world
    world.add_email("g", "D1", keywords={"$draft": True}, subject="The report",
                    attachments=[{"name": "report.pdf", "size": attached["size"], "type": "application/pdf",
                                  "blobId": "Bpart"}])
    # Saving a draft sends nothing: no tag.
    response, _ = await fs.call("/api/mail/jmap", "POST", {
        "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
        "methodCalls": [["Email/get", {"accountId": "g", "ids": ["D1"]}, "0"]]})
    assert response.code == 200
    await asyncio.sleep(0.05)
    assert "email-attachment" not in _file_tags(fs.conn, ["Docs/report.pdf"])["Docs/report.pdf"]
    response, _ = await fs.call("/api/mail/jmap", "POST", {
        "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
        "methodCalls": [["EmailSubmission/set", {"accountId": "g", "create": {"s": {"emailId": "D1", "identityId": "i"}}}, "0"]]})
    assert response.code == 200
    await until(lambda: "email-attachment" in _file_tags(fs.conn, ["Docs/report.pdf"])["Docs/report.pdf"],
                message="tagged")
    assert autotags.pending_attached(fs.conn, "ana", "g") == []
    origin = fs.conn.execute("SELECT origin_json FROM user_tag_auto WHERE kind = 'file'").fetchone()[0]
    assert '"id": "D1"' in origin and '"title": "The report"' in origin


async def test_a_refused_send_tags_nothing(fs):
    await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    world = JmapWorld()
    world.submission_refusal = {"type": "forbiddenToSend"}
    fs.fake.world = world
    world.add_email("g", "D2", attachments=[{"name": "report.pdf", "size": 15}])
    await fs.call("/api/mail/jmap", "POST", {
        "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:submission"],
        "methodCalls": [["EmailSubmission/set", {"accountId": "g", "create": {"s": {"emailId": "D2"}}}, "0"]]})
    await asyncio.sleep(0.2)
    assert "email-attachment" not in _file_tags(fs.conn, ["Docs/report.pdf"])["Docs/report.pdf"]
    assert len(autotags.pending_attached(fs.conn, "ana", "g")) == 1


async def test_send_later_tags_the_files_it_sends(fs):
    from datetime import datetime, timedelta, timezone

    from tests.next.mail.test_timers import FakeQueue, iso

    await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    world = JmapWorld()
    fs.fake.world = world
    for box, role in (("drafts", "drafts"), ("sent", "sent")):
        world.add_mailbox("g", box, role)
    world.account("g")["identities"]["I1"] = {"id": "I1", "email": ANA}
    world.add_email("g", "D3", subject="Later", mailboxIds={"drafts": True}, keywords={"$draft": True},
                    to=[{"email": "cy@x.test"}], attachments=[{"name": "report.pdf", "size": 15}])
    queue = FakeQueue()
    row = queue.add("mail.send_later", {"accountId": "g", "emailId": "D3", "identityId": "I1",
                                        "sendAt": iso(datetime.now(timezone.utc) - timedelta(minutes=1))})
    assert (await queue.run(row))["state"] == "done"
    assert "email-attachment" in _file_tags(fs.conn, ["Docs/report.pdf"])["Docs/report.pdf"]
    assert autotags.pending_attached(fs.conn, "ana", "g") == []


async def test_after_send_needs_a_submission_unless_told(fs):
    from aird.next.mail import creds

    await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    world = JmapWorld()
    fs.fake.world = world
    world.add_email("g", "D4", attachments=[{"name": "report.pdf", "size": 15}])
    cred = await creds.get(fs.conn, "ana")
    assert await autotags.after_send(fs.conn, cred, "g", ["D4"]) == []
    assert await autotags.after_send(fs.conn, cred, "g", ["D4"], checked=True) == ["Docs/report.pdf"]
    # Each file is matched once.
    assert await autotags.after_send(fs.conn, cred, "g", ["D4"], checked=True) == []
