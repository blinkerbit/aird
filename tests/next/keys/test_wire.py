"""canon, b64u, L(), kid and the key-log hash vector (shared with the web library, docs/build-notes/e2ee-built-A.md)."""

from __future__ import annotations

import hashlib

import pytest

from aird.next.keys import keylog, wire


def test_log_hash_vector():
    # The fixed entry, its canonical text and its hash: the web's canon must give the same bytes.
    assert wire.canon(wire.LOG_VECTOR_ENTRY) == wire.LOG_VECTOR_CANON
    assert wire.LOG_VECTOR_CANON == (
        '{"at":1766188800000,"body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","kind":"account",'
        '"prev":"","seq":1,"subject":"1","user":"asha"}'
    )
    by_hand = wire.b64u(hashlib.sha256(wire.LOG_VECTOR_CANON.encode("utf-8")).digest())
    assert by_hand == "lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps"
    assert wire.entry_hash(wire.LOG_VECTOR_ENTRY) == wire.LOG_VECTOR_HASH == by_hand
    # The body is b64u(SHA-256(canon(x))) of what the entry is about; here x hashes like the empty string does.
    assert wire.LOG_VECTOR_ENTRY["body"] == wire.b64u(hashlib.sha256(b"").digest())


def test_second_entry_chains_to_the_first():
    second = dict(wire.LOG_VECTOR_ENTRY, seq=2, kind="device-add", subject="AAAAAAAAAAAAAAAAAAAAAA", prev=wire.LOG_VECTOR_HASH)
    assert wire.entry_hash(second) == "jQ7e7-Qmle2wAm5pc2A2NJKIPLP0wu4GDXFMD87WU2g"
    first = {**wire.LOG_VECTOR_ENTRY, "hash": wire.LOG_VECTOR_HASH}
    assert keylog.check_chain([first, {**second, "hash": wire.entry_hash(second)}])
    assert not keylog.check_chain([{**second, "hash": wire.entry_hash(second)}])


def test_entry_hash_ignores_extra_fields():
    assert wire.entry_hash({**wire.LOG_VECTOR_ENTRY, "hash": "x", "extra": 1}) == wire.LOG_VECTOR_HASH


def test_canon_rules():
    assert wire.canon({"b": [3, {"z": 1, "a": None}], "a": "é\n\"\\", "c": True}) == '{"a":"é\\n\\"\\\\","b":[3,{"a":null,"z":1}],"c":true}'
    # Control characters as lower-case \u00xx, like JSON.stringify.
    assert wire.canon("\x01\x1f") == '"\\u0001\\u001f"'
    assert wire.canon_bytes({"k": "ü"}) == '{"k":"ü"}'.encode("utf-8")


@pytest.mark.parametrize("value", [1.5, 2**53, {"\U0001F600": 1}, "\ud800", {"a": [{"b": 0.1}]}])
def test_check_canon_refuses_what_js_would_write_differently(value):
    with pytest.raises(wire.CanonError):
        wire.check_canon(value)


def test_check_canon_accepts_plain_values():
    wire.check_canon({"a": [1, -2, True, None, "x"], "b": {"c": 2**53 - 1}})


def test_b64u():
    assert wire.b64u(b"\xfb\xff") == "-_8"
    assert wire.unb64u("-_8") == b"\xfb\xff"
    for bad in ("-_8=", "+/8", "a", "ab!", None, 12, "-_9"):
        with pytest.raises(ValueError):
            wire.unb64u(bad)


def test_label_and_signed_message():
    assert wire.L("device") == b"aird-e2ee/v1/device"
    assert wire.signed_message("bundle", {"b": 1, "a": 2}) == b'aird-e2ee/v1/bundle\x00{"a":2,"b":1}'


def test_kid_is_22_characters():
    assert wire.kid(b"\x00" * 1216) == wire.b64u(hashlib.sha256(b"\x00" * 1216).digest()[:16])
    assert len(wire.kid(b"x")) == 22


def test_ed25519_vector_with_a_fixed_seed():
    # Ed25519 is deterministic: seed 32 × 0x01, message L("device") || 0 || canon(record).
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    from aird.next.keys import verify

    key = Ed25519PrivateKey.from_private_bytes(b"\x01" * 32)
    record = {"v": 1, "user": "asha", "id": "AAAAAAAAAAAAAAAAAAAAAA", "name": "Test", "created": 1766188800000}
    message = wire.signed_message("device", record)
    signature = key.sign(message)
    public = key.public_key().public_bytes_raw()
    assert wire.b64u(public) == "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w"
    assert verify.ed_verify(public, signature, message)
    assert not verify.ed_verify(public, signature, message + b" ")


def test_optional_why_is_hashed_only_when_present():
    left = dict(wire.LOG_VECTOR_ENTRY, seq=2, kind="device-remove", subject="AAAAAAAAAAAAAAAAAAAAAA",
                prev=wire.LOG_VECTOR_HASH, why="left")
    canon = (
        '{"at":1766188800000,"body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","kind":"device-remove",'
        '"prev":"lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps","seq":2,"subject":"AAAAAAAAAAAAAAAAAAAAAA","user":"asha","why":"left"}'
    )
    assert wire.b64u(hashlib.sha256(canon.encode()).digest()) == wire.entry_hash(left) == "Ro0WSMMXKlRpRmJ5qqAlNFr7o5JEYjFvRTXpTBnmOEk"
    # Absent or None: the same hash as before the field existed.
    assert wire.entry_hash({**wire.LOG_VECTOR_ENTRY, "why": None}) == wire.LOG_VECTOR_HASH
