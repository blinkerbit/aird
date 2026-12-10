"""aird.mail.stalwart: the received-files fix and service-password permissions."""

from __future__ import annotations

from unittest import mock

from aird.mail import stalwart
from aird.mail.stalwart import Stalwart


def _answer(data):
    response = mock.Mock()
    response.json.return_value = data
    response.raise_for_status.return_value = None
    return response


def test_list_attachments_reads_method_responses():
    """It read ``methodCalls`` from the answer, so received files were always empty."""
    client = Stalwart("http://127.0.0.1:1", "token")
    session = {"apiUrl": "http://127.0.0.1:1/jmap/", "primaryAccounts": {"urn:ietf:params:jmap:mail": "a1"}}
    answer = {
        "methodResponses": [
            ["Email/query", {"ids": ["e1"]}, "q"],
            ["Email/get", {"list": [{
                "id": "e1", "subject": "Report", "receivedAt": "2026-12-01T09:00:00Z",
                "from": [{"email": "x@example.com", "name": "X"}],
                "attachments": [{"name": "r.pdf", "blobId": "B1", "size": 1234}],
            }]}, "g"],
        ],
        "sessionState": "s",
    }
    with mock.patch.object(stalwart.requests, "get", return_value=_answer(session)), \
            mock.patch.object(stalwart.requests, "post", return_value=_answer(answer)) as post:
        files = client.list_attachments("ana@example.com", "pw")
    assert post.call_args.kwargs["auth"] == ("ana@example.com", "pw")
    assert files == [{
        "name": "r.pdf", "subject": "Report", "size": 1234, "from_email": "x@example.com", "from_name": "X",
        "email_id": "e1", "blob_id": "B1", "received_at": "2026-12-01T09:00:00Z",
    }]


def _created(secret="sekrit"):
    return _answer({"methodResponses": [["x:AppPassword/set", {"created": {"p1": {"id": "ap9", "secret": secret}}},
                                         "c0"]]})


def test_app_passwords_inherit_unless_asked():
    client = Stalwart("http://127.0.0.1:1", "token")
    with mock.patch.object(stalwart.requests, "post", return_value=_created()) as post:
        assert client.create_app_password("acc", "Thunderbird") == "sekrit"
    body = post.call_args.kwargs["json"]["methodCalls"][0][1]["create"]["p1"]
    assert body["permissions"] == {"@type": "Inherit"} and body["description"] == "Thunderbird"


def test_restricted_service_password():
    client = Stalwart("http://127.0.0.1:1", "token")
    with mock.patch.object(stalwart.requests, "post", return_value=_created()) as post:
        assert client.create_app_password_with_id(
            "acc", stalwart.SERVICE_PASSWORD_LABEL, permissions=stalwart.service_password_permissions()
        ) == ("ap9", "sekrit")
    body = post.call_args.kwargs["json"]["methodCalls"][0][1]["create"]["p1"]
    assert body["permissions"]["@type"] == "Disable"
    disabled = body["permissions"]["permissions"]
    for name in ("sysAccountPasswordUpdate", "sysAppPasswordCreate", "sysApiKeyCreate", "sysPasskeyCreate",
                 "sysOAuthGrantDestroy", "sysAccountSettingsUpdate", "jmapPushSubscriptionCreate"):
        assert disabled[name] is True
    assert all(value is True for value in disabled.values())
