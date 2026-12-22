"""aird.mail.stalwart: the encryption-at-rest calls "Encrypt my stored mail" makes (Stalwart faked)."""

from __future__ import annotations

from unittest import mock

import pytest

from aird.mail import stalwart
from aird.mail.stalwart import PublicKeyRejected, Stalwart, StalwartError, encryption_at_rest_body

ARMORED = "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxjMEZ\n-----END PGP PUBLIC KEY BLOCK-----\n"


def _answer(name, result):
    response = mock.Mock()
    response.json.return_value = {"methodResponses": [[name, result, "c0"]], "sessionState": "s"}
    response.raise_for_status.return_value = None
    return response


def _sent(post):
    payload = post.call_args.kwargs["json"]
    assert payload["using"] == ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"]
    return payload["methodCalls"][0][0], payload["methodCalls"][0][1]


def test_body_is_disabled_or_enabled_with_the_key():
    assert encryption_at_rest_body(None) == {"@type": "Disabled"}
    assert encryption_at_rest_body("") == {"@type": "Disabled"}
    assert encryption_at_rest_body("pk1") == {
        "@type": "Enabled", "publicKey": "pk1", "headerProtection": "noConfidentiality",
        "encryptOnAppend": True, "allowSpamTraining": False,
    }
    assert encryption_at_rest_body("pk1", encrypt_on_append=False)["encryptOnAppend"] is False


def test_new_accounts_still_start_disabled():
    assert stalwart.user_account_body("ana", "d1", "")["encryptionAtRest"] == {"@type": "Disabled"}


def test_create_public_key_names_the_account():
    client = Stalwart("http://127.0.0.1:1", "token")
    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:PublicKey/set", {"created": {"k1": {"id": "pk9"}}})) as post:
        assert client.create_public_key("acc1", ARMORED) == "pk9"
    method, args = _sent(post)
    assert method == "x:PublicKey/set"
    assert args == {"accountId": "acc1", "create": {"k1": {"description": stalwart.AT_REST_KEY_DESCRIPTION, "key": ARMORED}}}


def test_a_refused_key_raises_with_the_reason():
    client = Stalwart("http://127.0.0.1:1", "token")
    refused = {"notCreated": {"k1": {"type": "invalidProperties", "properties": ["key"], "description": "Unsupported algorithm"}}}
    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:PublicKey/set", refused)):
        with pytest.raises(PublicKeyRejected, match="Unsupported algorithm"):
            client.create_public_key("acc1", ARMORED)


def test_public_key_reads_what_stalwart_made_of_it():
    client = Stalwart("http://127.0.0.1:1", "token")
    item = {"id": "pk9", "keyType": "openPgp", "fingerprints": {"AB12": True}, "warnings": {"addressMismatch": True},
            "capabilities": {"aead": True}}
    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:PublicKey/get", {"list": [item]})) as post:
        got = client.public_key("acc1", "pk9")
    assert _sent(post) == ("x:PublicKey/get", {"accountId": "acc1", "ids": ["pk9"]})
    assert got == {"id": "pk9", "keyType": "openPgp", "fingerprints": ["AB12"], "warnings": ["addressMismatch"],
                   "capabilities": ["aead"]}


def test_set_encryption_at_rest_updates_only_that_account():
    client = Stalwart("http://127.0.0.1:1", "token")
    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:Account/set", {"updated": {"acc1": None}})) as post:
        client.set_encryption_at_rest("acc1", "pk9")
    method, args = _sent(post)
    assert method == "x:Account/set"
    assert list(args["update"]) == ["acc1"]
    assert args["update"]["acc1"] == {"encryptionAtRest": encryption_at_rest_body("pk9")}

    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:Account/set", {"updated": {"acc1": None}})) as post:
        client.set_encryption_at_rest("acc1", None)
    assert _sent(post)[1] == {"update": {"acc1": {"encryptionAtRest": {"@type": "Disabled"}}}}


def test_set_encryption_at_rest_refused_raises():
    client = Stalwart("http://127.0.0.1:1", "token")
    refused = {"notUpdated": {"acc1": {"type": "invalidProperties", "description": "baseline is not allowed"}}}
    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:Account/set", refused)):
        with pytest.raises(StalwartError, match="baseline"):
            client.set_encryption_at_rest("acc1", "pk9")
    with pytest.raises(StalwartError):
        client.set_encryption_at_rest("", "pk9")


def test_destroy_public_key():
    client = Stalwart("http://127.0.0.1:1", "token")
    with mock.patch.object(stalwart.requests, "post", return_value=_answer("x:PublicKey/set", {"destroyed": ["pk9"]})) as post:
        client.destroy_public_key("acc1", "pk9")
    assert _sent(post) == ("x:PublicKey/set", {"accountId": "acc1", "destroy": ["pk9"]})


def test_fingerprints_are_read_whatever_their_shape():
    from aird.mail.stalwart import _strings
    from aird.next.mail.e2ee.atrest import _mismatch

    fp = "ab" * 32
    assert _strings({"AB": True}) == ["AB"]
    assert _strings([{"algorithm": "sha256", "value": fp.upper()}]) == ["sha256", fp.upper()]
    assert not _mismatch(fp, [fp.upper()])
    assert not _mismatch(fp, ["sha256", " ".join(fp[i:i + 4] for i in range(0, 64, 4)).upper()])
    assert not _mismatch(fp, [])
    assert not _mismatch(fp, ["openPgp"])
    assert _mismatch(fp, ["cd" * 32])
