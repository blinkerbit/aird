"""Sanity checks on what clients send: shapes, sizes and the Ed25519 half of signatures.

The server can't prove keys are honest (clients check the key log and both
signature halves, docs/e2ee-format.md §4); these checks only stop malformed or
obviously wrong data from being stored and served to other people. Every
failure is a 422 :class:`~aird.next.keys.errors.KeysError`: ``malformed`` with
the field in ``detail``, or ``bad_signature`` / ``wrong_key``.

Sizes (format §1): X-Wing public key 1216 bytes, KEM ciphertext 1120,
Ed25519 public key 32 and signature 64, ML-DSA-65 public key 1952 and
signature 3309; AES-GCM iv 12, tag 16.

The ML-DSA-65 half is checked only for its size, unless :data:`VERIFY_PQ` is
turned on (``cryptography`` ≥ 47 with OpenSSL ML-DSA can verify it). It is off
until the web library's test vectors are confirmed to verify here too.
"""

from __future__ import annotations

import re
from typing import Any

from aird.next.keys import wire
from aird.next.keys.errors import fail, malformed

XWING_PK = 1216
XWING_CT = 1120
ED_PK = 32
ED_SIG = 64
PQ_PK = 1952
PQ_SIG = 3309
IV = 12
TAG = 16
COMMIT = 32

#: Verify the ML-DSA-65 half too (when the cryptography build has ML-DSA).
VERIFY_PQ = False

DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
#: Object and folder ids in Encrypted storage (format §7.3): 22 b64u characters, or ``root``.
VAULT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
#: ``admin`` is the admin lock of a managed account (docs/e2ee-admin-recovery.md §2.2).
UNLOCK_KINDS = ("recovery", "passphrase", "passkey", "admin")
#: The fields of an admin recovery key record (docs/e2ee-admin-recovery.md §2.1), nothing else.
ADMIN_KEY_FIELDS = frozenset({"v", "id", "pub", "created", "by", "gen"})
PLATFORMS = ("web", "android")
MAX_WRAP_BYTES = 2048
MAX_KEYRING_BYTES = 64 * 1024
MAX_PARAMS_BYTES = 2048
MAX_RECORD_BYTES = 8192
NAME_MAX = 100


# --------------------------------------------------------------------------- small pieces


def obj(value: Any, where: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise malformed(where)
    return value


def integer(value: Any, where: str, *, low: int = 0, high: int = wire.MAX_SAFE_INT) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise malformed(where)
    return value


def text(value: Any, where: str, *, low: int = 1, high: int = 200) -> str:
    if not isinstance(value, str) or not low <= len(value) <= high or any(ord(c) < 32 for c in value):
        raise malformed(where)
    return value


def b64(value: Any, where: str, size: int | None = None, *, low: int = 0, high: int = 1 << 20) -> bytes:
    """The bytes of a b64u field, exactly *size* long when given (else *low*..*high*)."""
    try:
        raw = wire.unb64u(value)
    except ValueError:
        raise malformed(where) from None
    if size is not None and len(raw) != size:
        raise malformed(where)
    if size is None and not low <= len(raw) <= high:
        raise malformed(where)
    return raw


def canon_ok(value: Any, where: str) -> None:
    try:
        wire.check_canon(value)
    except wire.CanonError:
        raise malformed(where) from None


def size_of(value: Any) -> int:
    return len(wire.canon_bytes(value))


# --------------------------------------------------------------------------- signatures


def ed_verify(public_key: bytes, signature: bytes, message: bytes) -> bool:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
    except (InvalidSignature, ValueError):
        return False
    return True


def pq_verify(public_key: bytes, signature: bytes, message: bytes) -> bool | None:
    """ML-DSA-65 (pure, empty context); None when this build of ``cryptography`` can't."""
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PublicKey
    except ImportError:
        return None
    try:
        MLDSA65PublicKey.from_public_bytes(public_key).verify(signature, message)
    except InvalidSignature:
        return False
    except Exception:  # noqa: BLE001 - an OpenSSL without ML-DSA
        return None
    return True


def hybrid_sig(value: Any, where: str) -> dict[str, str]:
    """``{ed, pq}`` with the right sizes."""
    sig = obj(value, where)
    b64(sig.get("ed"), f"{where}.ed", ED_SIG)
    b64(sig.get("pq"), f"{where}.pq", PQ_SIG)
    return {"ed": sig["ed"], "pq": sig["pq"]}


def check_hybrid(sig: dict[str, str], *, ed_pk: str, pq_pk: str, name: str, signed: Any, where: str) -> None:
    """The Ed25519 half of ``hsign(…, name, signed)`` (and the ML-DSA half with :data:`VERIFY_PQ`)."""
    message = wire.signed_message(name, signed)
    if not ed_verify(wire.unb64u(ed_pk), wire.unb64u(sig["ed"]), message):
        raise fail(422, "bad_signature", where)
    if VERIFY_PQ and pq_verify(wire.unb64u(pq_pk), wire.unb64u(sig["pq"]), message) is False:
        raise fail(422, "bad_signature", where)


def check_device_sig(sig: Any, *, ed_pk: str, message: bytes, where: str) -> None:
    """A device's Ed25519 signature (``dsign``) over *message*."""
    raw = b64(sig, where, ED_SIG)
    if not ed_verify(wire.unb64u(ed_pk), raw, message):
        raise fail(422, "bad_signature", where)


# --------------------------------------------------------------------------- objects


def sealed_box(value: Any, where: str, *, max_bytes: int) -> dict[str, Any]:
    """``{"v":1,"iv","ct"}``: the sealed keyring or a sealed manifest."""
    box = obj(value, where)
    canon_ok(box, where)
    if size_of(box) > max_bytes:
        raise fail(413, "too_large", where)
    if box.get("v") != 1:
        raise malformed(f"{where}.v")
    b64(box.get("iv"), f"{where}.iv", IV)
    b64(box.get("ct"), f"{where}.ct", low=TAG, high=max_bytes)
    return box


def wrap(value: Any, where: str, *, for_key: str | None = None) -> dict[str, Any]:
    """A wrap ``{"v":1,"kid","kem","iv","w"}`` (format §1.2), at most 2 KB.

    With *for_key* (a b64u X-Wing public key), its ``kid`` must be that key's.
    """
    item = obj(value, where)
    canon_ok(item, where)
    if size_of(item) > MAX_WRAP_BYTES:
        raise fail(413, "too_large", where)
    if item.get("v") != 1:
        raise malformed(f"{where}.v")
    if not isinstance(item.get("kid"), str) or len(item["kid"]) != 22:
        raise malformed(f"{where}.kid")
    b64(item.get("kid"), f"{where}.kid", 16)
    b64(item.get("kem"), f"{where}.kem", XWING_CT)
    b64(item.get("iv"), f"{where}.iv", IV)
    b64(item.get("w"), f"{where}.w", low=TAG + 1, high=1024)
    if for_key is not None and item["kid"] != wire.kid(wire.unb64u(for_key)):
        raise fail(422, "wrong_key", where)
    return item


def bundle(value: Any, username: str, *, gen: int | None = None, where: str = "bundle") -> dict[str, Any]:
    """A stored bundle ``{bundle, self, prev?}`` (format §2) with its ``self`` signature checked."""
    stored = obj(value, where)
    inner = obj(stored.get("bundle"), f"{where}.bundle")
    if inner.get("v") != 1:
        raise malformed(f"{where}.bundle.v")
    if inner.get("user") != username:
        raise malformed(f"{where}.bundle.user")
    integer(inner.get("gen"), f"{where}.bundle.gen", low=1, high=1_000_000)
    if gen is not None and inner["gen"] != gen:
        raise malformed(f"{where}.bundle.gen")
    b64(inner.get("enc"), f"{where}.bundle.enc", XWING_PK)
    b64(inner.get("ed"), f"{where}.bundle.ed", ED_PK)
    b64(inner.get("pq"), f"{where}.bundle.pq", PQ_PK)
    integer(inner.get("created"), f"{where}.bundle.created")
    canon_ok(inner, f"{where}.bundle")
    self_sig = hybrid_sig(stored.get("self"), f"{where}.self")
    check_hybrid(self_sig, ed_pk=inner["ed"], pq_pk=inner["pq"], name="bundle", signed=inner, where=f"{where}.self")
    out: dict[str, Any] = {"bundle": inner, "self": self_sig}
    if stored.get("prev") is not None:
        out["prev"] = hybrid_sig(stored.get("prev"), f"{where}.prev")
    return out


def check_prev(stored: dict[str, Any], previous: dict[str, Any], where: str = "bundle.prev") -> None:
    """``prev`` = ``hsign(gen g-1 keys, "bundle-next", bundle)``; *previous* is generation g-1's stored bundle."""
    if "prev" not in stored:
        raise malformed(where)
    old = previous["bundle"]
    check_hybrid(stored["prev"], ed_pk=old["ed"], pq_pk=old["pq"], name="bundle-next", signed=stored["bundle"], where=where)


def device_record(value: Any, username: str, where: str = "record") -> dict[str, Any]:
    """A device record (format §3)."""
    record = obj(value, where)
    if record.get("v") != 1:
        raise malformed(f"{where}.v")
    if record.get("user") != username:
        raise malformed(f"{where}.user")
    if not isinstance(record.get("id"), str) or not DEVICE_ID_RE.match(record["id"]):
        raise malformed(f"{where}.id")
    b64(record["id"], f"{where}.id", 16)
    b64(record.get("enc"), f"{where}.enc", XWING_PK)
    b64(record.get("ed"), f"{where}.ed", ED_PK)
    text(record.get("name"), f"{where}.name", high=NAME_MAX)
    if record.get("platform") not in PLATFORMS:
        raise malformed(f"{where}.platform")
    integer(record.get("created"), f"{where}.created")
    canon_ok(record, where)
    if size_of(record) > MAX_RECORD_BYTES:
        raise fail(413, "too_large", where)
    return record


def cert(value: Any, record: dict[str, Any], account_bundle: dict[str, Any], where: str = "cert") -> dict[str, str]:
    """``hsign(account gen keys, "device", record)``, checked against *account_bundle* (stored form)."""
    sig = hybrid_sig(value, where)
    inner = account_bundle["bundle"]
    check_hybrid(sig, ed_pk=inner["ed"], pq_pk=inner["pq"], name="device", signed=record, where=where)
    return sig


def unlock(value: Any, where: str = "unlock") -> dict[str, Any]:
    """An unlock method (format §3) whose wrap is for its ``pub``, with its ``sig`` (shape only; see :func:`check_unlock_sig`)."""
    item = obj(value, where)
    if item.get("v") != 1:
        raise malformed(f"{where}.v")
    kind = item.get("kind")
    if kind not in UNLOCK_KINDS:
        raise malformed(f"{where}.kind")
    uid = item.get("id")
    if kind == "recovery" and uid != "kit":
        raise malformed(f"{where}.id")
    if kind == "passphrase" and uid != "pass":
        raise malformed(f"{where}.id")
    if kind == "passkey":
        b64(uid, f"{where}.id", low=1, high=1023)
    if kind == "admin" and (not isinstance(uid, str) or len(uid) != 22):
        raise malformed(f"{where}.id")
    params = obj(item.get("params"), f"{where}.params")
    canon_ok(params, f"{where}.params")
    if size_of(params) > MAX_PARAMS_BYTES:
        raise malformed(f"{where}.params")
    if kind == "passphrase":
        b64(params.get("salt"), f"{where}.params.salt", 16)
        for name in ("m", "t", "p"):
            integer(params.get(name), f"{where}.params.{name}", low=1, high=1 << 24)
    if kind == "passkey":
        b64(params.get("salt"), f"{where}.params.salt", 32)
        if "name" in params:
            text(params.get("name"), f"{where}.params.name", high=NAME_MAX)
    if kind == "admin":
        integer(params.get("created"), f"{where}.params.created")
    pub = b64(item.get("pub"), f"{where}.pub", XWING_PK)
    if kind == "admin" and uid != wire.kid(pub):
        raise malformed(f"{where}.id")
    wrap(item.get("wrap"), f"{where}.wrap", for_key=item["pub"])
    hybrid_sig(item.get("sig"), f"{where}.sig")
    canon_ok(item, where)
    return item


def unlock_signed(item: dict[str, Any], username: str) -> dict[str, Any]:
    """What an unlock's ``sig`` covers: ``{v:1, user, kind, id, params, pub}`` (everything but the wrap)."""
    return {"v": 1, "user": username, "kind": item["kind"], "id": item["id"], "params": item["params"], "pub": item["pub"]}


def check_unlock_sig(item: dict[str, Any], username: str, signer: dict[str, Any], where: str = "unlock") -> None:
    """``sig = hsign(gen keys, "unlock", unlock_signed(…))`` against the stored bundle *signer* (``{bundle, self}``)."""
    check_hybrid(item["sig"], ed_pk=signer["bundle"]["ed"], pq_pk=signer["bundle"]["pq"], name="unlock",
                 signed=unlock_signed(item, username), where=f"{where}.sig")


def unlock_public(item: dict[str, Any]) -> dict[str, Any]:
    """An unlock without its wrap: what its key-log entries commit to (the wrap changes at every rotation)."""
    return {key: value for key, value in item.items() if key != "wrap"}


def admin_key_record(value: Any, where: str = "record") -> dict[str, Any]:
    """An admin recovery key record ``{v:1, id, pub, created, by, gen}`` (docs/e2ee-admin-recovery.md §2.1):
    exactly those fields, a 1216-byte X-Wing ``pub`` and ``id == kid(pub)``. The caller checks ``by``,
    ``gen`` and the signature (:func:`check_admin_key_sig`)."""
    record = obj(value, where)
    if set(record) != ADMIN_KEY_FIELDS:
        raise malformed(where)
    if record.get("v") != 1:
        raise malformed(f"{where}.v")
    pub = b64(record.get("pub"), f"{where}.pub", XWING_PK)
    if not isinstance(record.get("id"), str) or record["id"] != wire.kid(pub):
        raise malformed(f"{where}.id")
    integer(record.get("created"), f"{where}.created")
    text(record.get("by"), f"{where}.by", high=128)
    integer(record.get("gen"), f"{where}.gen", low=1, high=1_000_000)
    canon_ok(record, where)
    return record


def check_admin_key_sig(record: dict[str, Any], sig: Any, signer: dict[str, Any], where: str = "sig") -> dict[str, str]:
    """``sig = hsign(by's gen keys, "admin-key", record)`` against the stored bundle *signer* (``{bundle, self}``)."""
    checked = hybrid_sig(sig, where)
    check_hybrid(checked, ed_pk=signer["bundle"]["ed"], pq_pk=signer["bundle"]["pq"], name="admin-key",
                 signed=record, where=where)
    return checked


def epoch_record(value: Any, space: str, where: str = "record") -> dict[str, Any]:
    """An epoch record (format §5): shape only; the caller checks ``by``, ``gen`` and the signature."""
    record = obj(value, where)
    if record.get("v") != 1:
        raise malformed(f"{where}.v")
    if record.get("space") != space:
        raise malformed(f"{where}.space")
    integer(record.get("epoch"), f"{where}.epoch", high=999_999_999)
    text(record.get("by"), f"{where}.by", high=128)
    if not isinstance(record.get("dev"), str) or not DEVICE_ID_RE.match(record["dev"]):
        raise malformed(f"{where}.dev")
    integer(record.get("gen"), f"{where}.gen", low=1, high=1_000_000)
    b64(record.get("commit"), f"{where}.commit", COMMIT)
    prev = record.get("prevCt")
    if prev is not None:
        box = obj(prev, f"{where}.prevCt")
        b64(box.get("iv"), f"{where}.prevCt.iv", IV)
        b64(box.get("ct"), f"{where}.prevCt.ct", low=TAG, high=1024)
    integer(record.get("at"), f"{where}.at")
    canon_ok(record, where)
    if size_of(record) > MAX_RECORD_BYTES:
        raise fail(413, "too_large", where)
    return record


SEALED_RE = re.compile(r"^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$")
#: A sealed push (format §8) stays under 3 KB.
MAX_PUSH_BYTES = 3072
SPACE_RE = re.compile(r"^[a-z][a-z0-9]{0,15}:[^\s\x00-\x1f\x7f]{1,400}$")


def is_sealed(value: Any) -> bool:
    """Whether *value* is a sealed field string (format §6.1)."""
    return isinstance(value, str) and len(value) < 16_000_000 and SEALED_RE.match(value) is not None


def sealed_push(payload: Any) -> dict[str, Any] | None:
    """A checked sealed push ``{v, space, e, iv, ct}`` (format §8), or None if it isn't one."""
    if not isinstance(payload, dict):
        return None
    try:
        if payload.get("v") != 1:
            return None
        space = payload.get("space")
        if not isinstance(space, str) or not SPACE_RE.match(space):
            return None
        epoch = payload.get("e")
        if not isinstance(epoch, int) or isinstance(epoch, bool) or not 0 <= epoch <= 999_999_999:
            return None
        if len(wire.unb64u(payload.get("iv"))) != IV or len(wire.unb64u(payload.get("ct"))) < TAG:
            return None
        out = {"v": 1, "space": space, "e": epoch, "iv": payload["iv"], "ct": payload["ct"]}
        if len(wire.canon_bytes(out)) > MAX_PUSH_BYTES:
            return None
        return out
    except ValueError:
        return None
