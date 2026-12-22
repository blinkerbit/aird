"""Checks on what a browser sends for "Encrypt my stored mail".

A mail key arrives as::

    {fp, algo, publicKey, sealed, attest: {record, sig}}

* ``fp``: the OpenPGP fingerprint, lower-case hex (40 for a v4 key, 64 for v6).
* ``algo``: ``curve25519-v6`` (Ed25519 + X25519, RFC 9580) or ``curve25519-v4``
  (the legacy EdDSA/cv25519 form, the fallback when a mail server refuses v6).
  ``mlkem768-x25519`` is accepted for when the browser library can make
  RFC 9980 keys.
* ``publicKey``: the ASCII-armored public key; never private material.
* ``sealed``: the private key sealed in the person's ``self:<user>`` space
  (``e2e1.…``, docs/e2ee-format.md §6.1); the server can't open it.
* ``attest``: ``record = {v:1, user, address, fp, keyHash, gen, at}`` with
  ``keyHash = b64u(SHA-256(utf8(publicKey)))`` and
  ``sig = hsign(gen keys, "mail-pgp", record)``. The server checks the Ed25519
  half against the person's stored bundle of that generation; other people's
  browsers check both halves against the person's verified key log before
  they encrypt to the key.
"""

from __future__ import annotations

import re
from typing import Any

from aird.next.keys import verify, wire
from aird.next.keys.errors import fail, malformed

FP_RE = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
ALGOS = ("curve25519-v6", "curve25519-v4", "mlkem768-x25519")
MAX_PUBLIC_KEY = 16 * 1024
MAX_SEALED = 48 * 1024
ATTEST_LABEL = "mail-pgp"
PUBLIC_BEGIN = "-----BEGIN PGP PUBLIC KEY BLOCK-----"
PUBLIC_END = "-----END PGP PUBLIC KEY BLOCK-----"


def key_hash(public_key: str) -> str:
    return wire.b64u(wire.sha256(public_key.encode("utf-8")))


def fingerprint(value: Any, where: str = "fp") -> str:
    if not isinstance(value, str) or not FP_RE.match(value):
        raise malformed(where)
    return value


def mail_key(body: dict[str, Any], *, username: str, address: str, conn: Any) -> dict[str, Any]:
    """The checked key from a ``POST /api/mail/e2ee/keys`` body (422 ``malformed`` / ``bad_signature``)."""
    from aird.next.keys import schema as keys_schema
    from aird.next.keys import store as keys_store

    fp = fingerprint(body.get("fp"))
    algo = body.get("algo")
    if algo not in ALGOS:
        raise malformed("algo")
    public_key = body.get("publicKey")
    if (not isinstance(public_key, str) or len(public_key) > MAX_PUBLIC_KEY
            or PUBLIC_BEGIN not in public_key or PUBLIC_END not in public_key):
        raise malformed("publicKey")
    if "PRIVATE KEY" in public_key.upper():
        raise malformed("publicKey")
    sealed = body.get("sealed")
    if not isinstance(sealed, str) or len(sealed) > MAX_SEALED or not verify.is_sealed(sealed):
        raise malformed("sealed")
    attest = verify.obj(body.get("attest"), "attest")
    record = verify.obj(attest.get("record"), "attest.record")
    try:
        wire.check_canon(record)
    except ValueError:
        raise malformed("attest.record") from None
    expected = {"v": 1, "user": username, "address": address.lower(), "fp": fp, "keyHash": key_hash(public_key)}
    for name, value in expected.items():
        if record.get(name) != value:
            raise malformed(f"attest.record.{name}")
    gen = verify.integer(record.get("gen"), "attest.record.gen", low=1, high=1_000_000)
    verify.integer(record.get("at"), "attest.record.at", low=1)
    if set(record) != {"v", "user", "address", "fp", "keyHash", "gen", "at"}:
        raise malformed("attest.record")
    sig = verify.hybrid_sig(attest.get("sig"), "attest.sig")
    stored = keys_store.bundle(keys_schema.ready(conn), username, gen)
    if stored is None:
        raise fail(422, "bad_signature", "attest.sig")
    bundle = stored.get("bundle") or {}
    verify.check_hybrid(sig, ed_pk=str(bundle.get("ed") or ""), pq_pk=str(bundle.get("pq") or ""),
                        name=ATTEST_LABEL, signed=record, where="attest.sig")
    return {"fingerprint": fp, "algo": algo, "public_key": public_key, "sealed_key": sealed,
            "attest": {"record": record, "sig": sig}}
