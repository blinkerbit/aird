"""Per-user storage layout.

Multi-user home::

    ROOT/{username}/
      .aird-shares/   received / shared files
      .aird-chats/    chat transcripts and chat file copies
      .aird-vault/    Encrypted storage (flag ``e2ee``): ciphertext only,
                      ``<folderId>/<objectId>.e2e`` (docs/e2ee-format.md §7.3)
      data/           browsable user files (get_user_root)

Single-user mode keeps ROOT as the browse root; ``.aird-shares`` and
``.aird-chats`` live beside files in ROOT.

Encrypted storage (``.aird-vault``) maps into the home like the other meta
folders, but only while the ``e2ee`` flag is on: with it off there is no
Encrypted storage and every path behaves exactly as before. The server holds
only ciphertext there, so every feature that reads content refuses or skips
these paths (:func:`is_vault_rel`, :func:`vault_refused_body`); listing,
mkdir, rename, delete, ranged upload and Range download keep working on the
ciphertext (:func:`vault_shape`).
"""

from __future__ import annotations

import logging
import os
import re
import shutil

import aird.constants as constants_module
from aird.constants import AIRD_META_FOLDER
from aird.core.security import legacy_folder_name, sanitize_username_for_folder

logger = logging.getLogger(__name__)

USER_DATA_DIRNAME = "data"
USER_SHARES_DIRNAME = ".aird-shares"
USER_CHATS_DIRNAME = ".aird-chats"
#: Blink photos and videos (aird/next/blinks); never browsable.
USER_BLINKS_DIRNAME = ".aird-blinks"
#: Encrypted storage (docs/e2ee-plan.md §6): ciphertext objects only.
USER_VAULT_DIRNAME = ".aird-vault"

_TOKEN_ONLY_USERNAMES = {"token_user", "admin_token"}
_RESERVED_HOME_NAMES = frozenset(
    {USER_DATA_DIRNAME, USER_SHARES_DIRNAME, USER_CHATS_DIRNAME, USER_BLINKS_DIRNAME, USER_VAULT_DIRNAME, AIRD_META_FOLDER}
)
_META_PREFIXES = (USER_SHARES_DIRNAME, USER_CHATS_DIRNAME, AIRD_META_FOLDER)


def _username_from_user(user) -> str:
    if not user:
        return ""
    if isinstance(user, dict):
        return str(user.get("username") or "")
    return str(user)


def _settings(*, root_dir: str | None = None, multi_user: bool | None = None) -> tuple[str, bool]:
    root = constants_module.ROOT_DIR if root_dir is None else root_dir
    mu = constants_module.MULTI_USER if multi_user is None else multi_user
    return root, mu


def _ensure_share_and_chat_dirs(home: str) -> None:
    shares = os.path.join(home, USER_SHARES_DIRNAME)
    chats = os.path.join(home, USER_CHATS_DIRNAME)
    try:
        os.makedirs(shares, exist_ok=True)
        os.makedirs(chats, exist_ok=True)
    except OSError:
        if not os.path.isdir(shares) or not os.path.isdir(chats):
            logger.exception("Could not create chat/share folders under %s", home)


def _migrate_home_entries_into_data(home: str, data: str) -> None:
    try:
        for name in os.listdir(home):
            if name in _RESERVED_HOME_NAMES:
                continue
            src = os.path.join(home, name)
            dest = os.path.join(data, name)
            if os.path.exists(dest):
                continue
            shutil.move(src, dest)
    except OSError:
        logger.exception("Failed to migrate user files into data/ under %s", home)


def user_home_for_username(
    username: str,
    *,
    root_dir: str | None = None,
    multi_user: bool | None = None,
) -> str:
    """Account folder (or ROOT in single-user / token-only mode)."""
    root, mu = _settings(root_dir=root_dir, multi_user=multi_user)
    if not mu:
        return root
    if not username or username in _TOKEN_ONLY_USERNAMES:
        return root
    safe_name = sanitize_username_for_folder(username)
    if not safe_name:
        logger.warning(
            "Cannot create safe folder for username %r, using global root", username
        )
        return root
    home = os.path.join(root, safe_name)
    if not os.path.isdir(home):
        legacy = legacy_folder_name(username)
        if legacy and legacy != safe_name:
            legacy_home = os.path.join(root, legacy)
            if os.path.isdir(legacy_home):
                home = legacy_home
    os.makedirs(home, exist_ok=True)
    return home


def ensure_user_home_layout(
    home: str,
    *,
    root_dir: str | None = None,
    multi_user: bool | None = None,
) -> str:
    """Create shares/chats/data dirs. Return the browsable data directory.

    In multi-user mode, existing files sitting in the account folder are moved
    into ``data/`` (except reserved names).
    """
    root, mu = _settings(root_dir=root_dir, multi_user=multi_user)
    _ensure_share_and_chat_dirs(home)

    if not mu or os.path.normpath(home) == os.path.normpath(root):
        return home

    data = os.path.join(home, USER_DATA_DIRNAME)
    if not os.path.isdir(data):
        os.makedirs(data, exist_ok=True)
        _migrate_home_entries_into_data(home, data)
    else:
        os.makedirs(data, exist_ok=True)
    return data


def user_data_dir_for_username(
    username: str,
    *,
    root_dir: str | None = None,
    multi_user: bool | None = None,
) -> str:
    home = user_home_for_username(
        username, root_dir=root_dir, multi_user=multi_user
    )
    return ensure_user_home_layout(home, root_dir=root_dir, multi_user=multi_user)


def user_home_from_data_root(data_root: str) -> str:
    normalized = os.path.normpath(data_root)
    if os.path.basename(normalized) == USER_DATA_DIRNAME:
        return os.path.dirname(normalized)
    return normalized


def _first_segment(rel: str) -> str:
    return (rel or "").replace("\\", "/").lstrip("/").split("/", 1)[0]


def is_meta_rel(rel: str) -> bool:
    first = _first_segment(rel)
    if first in _META_PREFIXES:
        return True
    return first == USER_VAULT_DIRNAME and vault_enabled()


def confine_root_for_rel(data_root: str, rel: str) -> str:
    if is_meta_rel(rel):
        return user_home_from_data_root(data_root)
    return data_root


def join_user_rel(data_root: str, rel: str) -> str:
    """Join a user-relative path, mapping ``.aird-chats`` / ``.aird-shares`` to home."""
    rel_norm = (rel or "").replace("\\", "/").lstrip("/")
    base = confine_root_for_rel(data_root, rel_norm)
    if not rel_norm:
        return os.path.abspath(base)
    return os.path.abspath(os.path.join(base, rel_norm.replace("/", os.sep)))


# --------------------------------------------------------------------------- Encrypted storage

#: Error codes (``{"error": code}``) for vault paths.
VAULT_REFUSED = "vault_refused"  # a feature that needs the file's content
VAULT_PATH = "vault_path"  # a path or name Encrypted storage doesn't keep
VAULT_CLIENT = "vault_client"  # aird-cli, WebDAV and the Android app before e2ee/1
VAULT_FOLDER_RE = re.compile(r"^(root|[A-Za-z0-9_-]{22})$")
VAULT_OBJECT_RE = re.compile(r"^[A-Za-z0-9_-]{22}\.e2e$")
_VAULT_WORDS = {
    VAULT_REFUSED: "The server can't open files in Encrypted storage, so it can't do this. Open the file in Aird in your browser.",
    VAULT_PATH: "Encrypted storage only keeps encrypted files that Aird made.",
    VAULT_CLIENT: "Encrypted storage opens only in Aird in your browser. WebDAV and aird-cli can't open it, and this app needs an update.",
}


def vault_enabled() -> bool:
    """Whether Encrypted storage exists right now (the ``e2ee`` flag, checked on every call)."""
    try:
        from aird.next import flags

        return flags.enabled("e2ee")
    except Exception:  # noqa: BLE001 - flags unreadable: no Encrypted storage
        logger.debug("e2ee flag unreadable", exc_info=True)
        return False


def _vault_parts(rel) -> list[str] | None:
    """The path's segments when its first one is ``.aird-vault`` in any case, else None."""
    if not isinstance(rel, str):
        return None
    parts = [part for part in rel.replace("\\", "/").split("/") if part and part != "."]
    if not parts or parts[0].casefold() != USER_VAULT_DIRNAME:
        return None
    return parts


def is_vault_rel(rel) -> bool:
    """Whether browse path *rel* is inside Encrypted storage (``.aird-vault/…``, any case).

    Always False while the ``e2ee`` flag is off: there is no Encrypted storage
    then, so nothing is refused or mapped and every path behaves as before.
    The path is checked first, so other paths never read the flag.
    """
    return _vault_parts(rel) is not None and vault_enabled()


def vault_shape(rel) -> str | None:
    """What a vault path names: ``"top"`` (``.aird-vault``), ``"folder"`` (``.aird-vault/<folderId>``),
    ``"object"`` (``.aird-vault/<folderId>/<objectId>.e2e``); None for anything else.

    Exact spelling only (the folder on disk is lower-case), and nothing deeper:
    Encrypted storage is flat (docs/e2ee-format.md §7.3).
    """
    parts = _vault_parts(rel)
    if parts is None or parts[0] != USER_VAULT_DIRNAME or ".." in parts:
        return None
    if len(parts) == 1:
        return "top"
    if not VAULT_FOLDER_RE.match(parts[1]):
        return None
    if len(parts) == 2:
        return "folder"
    if len(parts) == 3 and VAULT_OBJECT_RE.match(parts[2]):
        return "object"
    return None


def vault_folder_of(rel) -> str | None:
    """``.aird-vault/<folderId>`` of an object or folder path (None for the top or a bad path)."""
    shape = vault_shape(rel)
    if shape not in ("folder", "object"):
        return None
    parts = _vault_parts(rel) or []
    return "/".join(parts[:2])


def vault_refused_body(code: str = VAULT_REFUSED, feature: str = "") -> dict:
    """The JSON a refusal answers with: ``{"error", "detail", "feature"?, "e2e"?}``."""
    body: dict = {"error": code, "detail": _VAULT_WORDS.get(code, _VAULT_WORDS[VAULT_REFUSED])}
    if feature:
        body["feature"] = feature
    if code == VAULT_CLIENT:
        body["e2e"] = "required-app-update"
    return body


def vault_client_refused(user_agent) -> bool:
    """aird-cli and the Android app before end-to-end (no ``e2ee/1``) can't use Encrypted storage."""
    agent = str(user_agent or "")
    if agent.lower().startswith("aird-cli"):
        return True
    return "AirdAndroid" in agent and "e2ee/1" not in agent
