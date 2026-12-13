"""/api/mail/jmap, upload and download against a fake Stalwart."""

from __future__ import annotations

import base64
import json

import pytest

from aird.next import flags
from aird.next.mail import accounts, creds, gateway, policy
from tests.next.mail.conftest import add_person, check

pytestmark = pytest.mark.asyncio

MAIL = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]


def jmap(*calls, using=MAIL):
    return {"using": using, "methodCalls": [list(c) for c in calls]}


def api_posts(fake):
    return [s for s in fake.seen if s["method"] == "POST" and s["path"] == "/jmap/"]


@pytest.fixture
def ana(gw):
    return add_person(gw.conn, gw.fake, "ana", account="g", shared={"j": "team"})


async def test_flag_off_is_a_gateway_disabled_body(gw, ana, flags_on):
    flags_on.discard(flags.MAIL_GATEWAY)
    for path in ("/api/mail/jmap", "/api/mail/download/g/B1/x.txt"):
        response, data = await gw.call(path)
        assert response.code == 404 and data["type"] == "urn:aird:gateway:disabled"
    response, data = await gw.call("/api/mail/upload/g/", "POST", b"abc")
    assert response.code == 404 and data["type"] == "urn:aird:gateway:disabled"
    assert gw.fake.seen == []


async def test_signed_out_is_401_not_a_redirect(gw, ana):
    response, data = await gw.call("/api/mail/jmap", user=None)
    assert response.code == 401 and data == {"error": "auth_required"}
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"]), user=None)
    assert response.code == 401


async def test_writes_need_xsrf(gw, ana):
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"]), xsrf=False)
    assert response.code == 403 and data == {"error": "xsrf_stale"}


async def test_session_is_rewritten_and_never_carries_the_secret(gw, ana):
    response, data = await gw.call("/api/mail/jmap")
    assert response.code == 200
    assert response.headers["Cache-Control"] == "no-store"
    check("GatewayLimits", data["capabilities"]["urn:aird:gateway"])
    assert "eventSourceUrl" not in data and data["apiUrl"] == "/api/mail/jmap"
    assert set(data["accounts"]) == {"g", "j"}
    assert "s3cret" not in response.body.decode()
    # Stalwart saw the person's own login, never anything else.
    sent = gw.fake.seen[-1]["headers"]["Authorization"]
    assert base64.b64decode(sent.split()[1]).decode() == "ana@mailserver.test:s3cret-app-pass"
    # Reachable accounts are recorded for live-topic authorisation.
    assert accounts.can_reach(gw.conn, "ana", "j") and not accounts.can_reach(gw.conn, "ana", "zz")
    assert accounts.primary(gw.conn, "ana") == "g"


async def test_allowed_calls_are_forwarded_normalised(gw, ana):
    body = jmap(["Mailbox/get", {"accountId": "g"}, "a"], ["Email/query", {"accountId": "j"}, "b"],
                using=["urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:websocket"])
    response, data = await gw.call("/api/mail/jmap", "POST", body)
    assert response.code == 200, response.body
    assert [r[0] for r in data["methodResponses"]] == ["Mailbox/get", "Email/query"]
    forwarded = api_posts(gw.fake)[-1]["body"]
    assert forwarded["using"] == ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]


@pytest.mark.parametrize("method", ["x:AppPassword/set", "x:ApiKey/query", "PushSubscription/set",
                                    "x:AccountSettings/set", "Principal/set", "x:Account/get"])
async def test_forbidden_methods_never_reach_stalwart(gw, ana, method):
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "a"], [method, {}, "b"]))
    assert response.code == 403
    assert data["type"] == "urn:aird:gateway:forbiddenMethod" and data["method"] == method
    assert api_posts(gw.fake) == []


async def test_argument_guards_over_http(gw, ana):
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(
        ["Mailbox/set", {"accountId": "g", "destroy": ["m1"], "onDestroyRemoveEmails": True}, "a"]))
    assert response.code == 403 and data["type"] == "urn:aird:gateway:forbiddenArgument"
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(
        ["Blob/copy", {"fromAccountId": "g", "accountId": "elsewhere", "blobIds": ["b"]}, "a"]))
    assert response.code == 403 and data["type"] == "urn:aird:gateway:forbiddenArgument"
    assert api_posts(gw.fake) == []


async def test_import_works_only_for_blobs_uploaded_through_the_gateway(gw, ana):
    importing = jmap(["Email/import", {"accountId": "g", "emails": {"e": {"blobId": "B1", "mailboxIds": {"m": True}}}},
                      "i"])
    response, data = await gw.call("/api/mail/jmap", "POST", importing)
    assert response.code == 403 and data["type"] == "urn:aird:gateway:forbiddenArgument"
    response, data = await gw.call("/api/mail/upload/g/", "POST", b"From: a@b\r\n\r\nhi\r\n",
                                   headers={"Content-Type": "message/rfc822"})
    assert response.code == 201 and data["blobId"] == "B1"
    response, data = await gw.call("/api/mail/jmap", "POST", importing)
    assert response.code == 200
    # Someone else cannot import ana's blob.
    add_person(gw.conn, gw.fake, "ben", account="h")
    importing["methodCalls"][0][1]["accountId"] = "h"
    response, data = await gw.call("/api/mail/jmap", "POST", importing, user="ben")
    assert response.code == 403


async def test_blob_upload_method_records_created_blobs(gw, ana):
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(
        ["Blob/upload", {"accountId": "g", "create": {"x": {"data": [{"data:asText": "hi"}]}}}, "u"],
        using=["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:blob"]))
    assert response.code == 200
    blob = data["methodResponses"][0][1]["created"]["x"]["id"]
    assert accounts.owns_blob(gw.conn, "ana", blob)
    assert not accounts.owns_blob(gw.conn, "ben", blob)


async def test_limits_over_http(gw, ana):
    calls = [["Core/echo", {}, f"c{i}"] for i in range(17)]
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(*calls))
    assert response.code == 413 and data["type"] == "urn:aird:gateway:tooLarge"
    big = json.dumps(jmap(["Core/echo", {"pad": "x" * (policy.OUR_LIMITS["maxSizeRequest"] + 10)}, "c"]))
    response, data = await gw.call("/api/mail/jmap", "POST", big)
    assert response.code == 413 and data["type"] == "urn:aird:gateway:tooLarge"
    assert api_posts(gw.fake) == []


async def test_bad_bodies_are_api_errors(gw, ana):
    response, data = await gw.call("/api/mail/jmap", "POST", b"{nope")
    assert response.code == 400 and data == {"error": "bad_request", "detail": "invalid_json"}
    response, data = await gw.call("/api/mail/jmap", "POST", {"hello": 1})
    assert response.code == 400 and data["error"] == "bad_request"


async def test_rate_limit(gw, ana, monkeypatch):
    monkeypatch.setattr(gateway, "limiter", policy.RateLimiter(1, burst=2))
    for _ in range(2):
        response, _ = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"]))
        assert response.code == 200
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"]))
    assert response.code == 429 and data["type"] == "urn:aird:gateway:rateLimited"
    assert int(response.headers["Retry-After"]) >= 1


async def test_a_401_flags_the_credential_and_it_is_never_retried(gw, ana):
    gw.fake.users["ana@mailserver.test"]["secret"] = "changed-elsewhere"
    response, data = await gw.call("/api/mail/jmap")
    assert response.code == 503 and data["type"] == "urn:aird:gateway:credentialRejected"
    assert response.headers["Retry-After"] == "3600"
    flag = creds.flag_of(gw.conn, "ana")
    assert flag and flag["source"] == "gateway"
    seen = len(gw.fake.seen)
    for path, method, body in (("/api/mail/jmap", "GET", None),
                               ("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"])),
                               ("/api/mail/download/g/B1/x.txt", "GET", None)):
        response, data = await gw.call(path, method, body)
        assert response.code == 503 and data["type"] == "urn:aird:gateway:credentialRejected"
    assert len(gw.fake.seen) == seen, "a rejected password must not be tried again"
    assert creds.flagged_accounts(gw.conn)[0]["username"] == "ana"


async def test_a_new_secret_is_a_new_credential(gw, ana):
    gw.fake.users["ana@mailserver.test"]["secret"] = "changed-elsewhere"
    await gw.call("/api/mail/jmap")
    from aird.mail import store

    store.save_mailbox(gw.conn, "ana", "ana@mailserver.test", "g", "changed-elsewhere")
    response, _ = await gw.call("/api/mail/jmap")
    assert response.code == 200


async def test_people_without_a_mailbox(gw):
    gw.conn.execute("INSERT INTO users (username, password_hash, role, active, created_at) "
                    "VALUES ('cy', '', 'user', 1, '')")
    gw.conn.commit()
    response, data = await gw.call("/api/mail/jmap", user="cy")
    assert response.code == 404 and data["type"] == "urn:aird:gateway:noMailbox"


async def test_a_missing_password_is_created_with_the_admin_api(gw, monkeypatch):
    add_person(gw.conn, gw.fake, "dee", account="k", secret="made-by-admin", store_secret=False)
    response, data = await gw.call("/api/mail/jmap", user="dee")
    # No admin API configured: a clear, retryable answer.
    assert response.code == 503 and data["type"] == "urn:aird:gateway:credentialMissing"
    assert response.headers["Retry-After"] == "60"

    made = []

    class Admin:
        def create_app_password_with_id(self, account, label, *, permissions=None):
            made.append((account, label))
            assert permissions["@type"] == "Disable" and permissions["permissions"]["sysAppPasswordCreate"]
            return "pw1", "made-by-admin"

    monkeypatch.setattr(creds, "_admin_client", lambda: Admin())
    creds._create_failed_at.clear()
    response, data = await gw.call("/api/mail/jmap", user="dee")
    assert response.code == 200, response.body
    assert made == [("k", "Aird")]


async def test_stalwart_down_is_upstream_unavailable(gw, ana):
    gw.fake.fail_status = 500
    response, data = await gw.call("/api/mail/jmap")
    assert response.code == 502 and data["type"] == "urn:aird:gateway:upstreamUnavailable"
    gw.fake.fail_status = None
    await gw.call("/api/mail/jmap")  # session cached again
    gw.fake.fail_status = 503
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"]))
    assert response.code == 502 and data["type"] == "urn:aird:gateway:upstreamUnavailable"


async def test_stalwart_request_errors_pass_through(gw, ana):
    await gw.call("/api/mail/jmap")
    gw.fake.jmap_handler = lambda user, body: (400, {"type": "urn:ietf:params:jmap:error:limit",
                                                     "limit": "maxSizeRequest", "status": 400})
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Core/echo", {}, "c"]))
    assert response.code == 400
    assert response.headers["Content-Type"].startswith("application/problem+json")
    assert data["type"] == "urn:ietf:params:jmap:error:limit"


async def test_large_responses_stream_through_intact(gw, ana):
    rows = [{"id": f"M{i}", "subject": "x" * 200} for i in range(5000)]
    gw.fake.jmap_handler = lambda user, body: (200, {"methodResponses": [["Email/get", {"list": rows}, "c"]],
                                                     "sessionState": "s1"})
    response, data = await gw.call("/api/mail/jmap", "POST", jmap(["Email/get", {"accountId": "g"}, "c"]))
    assert response.code == 200 and len(data["methodResponses"][0][1]["list"]) == 5000


async def test_staging_guard_keeps_a_staging_aird_off_other_servers(gw, ana, monkeypatch):
    monkeypatch.setenv("AIRD_STAGING", "1")  # the fake does not listen on 28000-28999
    response, data = await gw.call("/api/mail/jmap")
    assert response.code == 502 and data["type"] == "urn:aird:gateway:upstreamUnavailable"
    assert gw.fake.seen == []


# -- upload ---------------------------------------------------------------------


async def test_upload_streams_to_stalwart(gw, ana):
    payload = bytes(range(256)) * 4096  # 1 MiB
    response, data = await gw.call("/api/mail/upload/g/", "POST", payload,
                                   headers={"Content-Type": "application/pdf"})
    assert response.code == 201, response.body
    assert data["size"] == len(payload) and data["accountId"] == "g"
    assert gw.fake.blobs[data["blobId"]] == payload
    assert accounts.owns_blob(gw.conn, "ana", data["blobId"])
    assert gateway._uploads_active == {}


async def test_upload_limits(gw, ana, monkeypatch):
    monkeypatch.setitem(policy.OUR_LIMITS, "maxSizeUpload", 50)
    response, data = await gw.call("/api/mail/upload/g/", "POST", b"x" * 100)
    assert response.code == 413 and data["type"] == "urn:aird:gateway:tooLarge"
    assert not [s for s in gw.fake.seen if "/upload/" in s["path"]]
    monkeypatch.setitem(gateway._uploads_active, "ana", 4)
    response, data = await gw.call("/api/mail/upload/g/", "POST", b"abc")
    assert response.code == 429 and data["type"] == "urn:aird:gateway:rateLimited"


async def test_upload_needs_a_valid_account_id(gw, ana):
    response, data = await gw.call("/api/mail/upload/g%2e%2e/", "POST", b"abc")
    assert response.code in (400, 404)


# -- download -------------------------------------------------------------------


async def test_download_is_always_an_attachment(gw, ana):
    gw.fake.blobs["B9"] = b"<html><script>alert(1)</script></html>"
    response, _ = await gw.call("/api/mail/download/g/B9/page.html?accept=text%2Fhtml")
    assert response.code == 200
    assert response.body == gw.fake.blobs["B9"]
    assert response.headers["Content-Type"] == "application/octet-stream"
    assert response.headers["Content-Disposition"].startswith("attachment")
    assert "page.html" in response.headers["Content-Disposition"]
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert response.headers["Content-Security-Policy"] == "sandbox"
    assert "accept=application%2Foctet-stream" in gw.fake.seen[-1]["path"]


async def test_download_of_a_large_blob(gw, ana):
    gw.fake.blobs["B10"] = bytes(range(256)) * 20000  # ~5 MB
    response, _ = await gw.call("/api/mail/download/g/B10/big.bin")
    assert response.code == 200 and response.body == gw.fake.blobs["B10"]


async def test_download_errors(gw, ana):
    response, data = await gw.call("/api/mail/download/g/NOPE/x.txt")
    assert response.code == 404 and data == {"error": "not_found"}
    gw.fake.fail_status = 500
    response, data = await gw.call("/api/mail/download/g/B1/x.txt")
    assert response.code == 502 and data["type"] == "urn:aird:gateway:upstreamUnavailable"


async def test_a_rejected_password_is_replaced_once_through_the_admin_api(gw, ana, monkeypatch):
    made = []

    class Admin:
        def create_app_password_with_id(self, account, label, *, permissions=None):
            made.append(account)
            secret = f"fresh-{len(made)}"
            return f"pw{len(made)}", secret

    monkeypatch.setattr(creds, "_admin_client", lambda: Admin())
    gw.fake.users["ana@mailserver.test"]["secret"] = "fresh-1"
    response, data = await gw.call("/api/mail/jmap")
    assert data["type"] == "urn:aird:gateway:credentialRejected"
    response, data = await gw.call("/api/mail/jmap")
    assert response.code == 200 and made == ["g"]
    assert creds.current(gw.conn, "ana").secret == "fresh-1"
    # If the new one is refused too, nothing is tried again for RECOVER_EVERY_S.
    gw.fake.users["ana@mailserver.test"]["secret"] = "something-else"
    upstream_seen = len(gw.fake.seen)
    gateway.upstream.sessions._items.clear()
    for _ in range(3):
        response, data = await gw.call("/api/mail/jmap")
        assert data["type"] == "urn:aird:gateway:credentialRejected"
    assert made == ["g"]
    assert len(gw.fake.seen) == upstream_seen + 1


async def test_sending_off_stops_sending_but_not_reading_or_cancelling(gw, ana):
    using = [*MAIL, "urn:ietf:params:jmap:submission"]
    gw.conn.execute("INSERT INTO user_features VALUES ('ana', 'mailSend', 0)")
    gw.conn.commit()
    create = jmap(["EmailSubmission/set", {"accountId": "g", "create": {"s": {"emailId": "e1", "identityId": "i1"}}}, "c"], using=using)
    response, data = await gw.call("/api/mail/jmap", "POST", create)
    assert response.code == 403 and data["type"] == "urn:aird:gateway:sendOff"
    check("GatewayError", data)
    assert api_posts(gw.fake) == []
    for call in (
        ["EmailSubmission/query", {"accountId": "g"}, "c"],
        ["EmailSubmission/set", {"accountId": "g", "update": {"s1": {"undoStatus": "canceled"}}}, "c"],
    ):
        response, data = await gw.call("/api/mail/jmap", "POST", jmap(call, using=using))
        assert response.code == 200, data
