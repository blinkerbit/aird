"""Fill a throwaway Aird with fake people, files, chats, lists and polls for the README demo.

    python scripts/demo/seed.py <root>

scripts/demo/kit.mjs runs this before it starts Aird, with XDG_DATA_HOME inside
a temporary folder. It refuses to run without AIRD_DEMO=1, so it can't write to
a real server's database by accident. Lists and polls come from the staging seed.
"""

from __future__ import annotations

import logging
import os
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(REPO), str(REPO / "scripts" / "staging")]

import fake_files  # noqa: E402
import seed as staging  # noqa: E402

PASSWORD = "Demo-only-passw0rd!"  # noqa: S105 - a throwaway server on loopback, deleted afterwards
PEOPLE = {"ana": "Ana Alvarez", "ben": "Ben Brooks", "cleo": "Cleo Chen"}
FLAGS = ("direct_messages", "voice_video", "lists", "polls", "meet", "reminders")
GROUP = "Harbour launch"
GROUP_LINES = [
    ("ben", "Morning! The harbour photos are in Files."),
    ("cleo", "They look great. I'd open with the sunset one."),
    ("ana", "Agreed. The launch list is up to date too."),
    ("ben", "Two things left on it. Quick call to close them?"),
    ("cleo", "Ready when you are 👋"),
]
DM_LINES = [
    ("cleo", "Booked noodles for Friday, 12:30."),
    ("ana", "Perfect, thank you!"),
]


def open_aird(root: Path):
    from aird import config, constants

    for module in (config, constants):
        module.ROOT_DIR = str(root)
        module.MULTI_USER = True
    from aird.database.db import get_data_dir
    from aird.db import init_db
    from aird.main import _open_db_connection

    path = os.path.join(get_data_dir(), "aird.sqlite3")
    constants.DB_PATH = path
    conn = _open_db_connection(path)
    init_db(conn)
    constants.DB_CONN = conn
    return conn


def seed_people(conn) -> None:
    from aird.db.config import save_feature_flags
    from aird.db.users import update_user
    from aird.services.user_service import UserService

    save_feature_flags(conn, dict.fromkeys(FLAGS, True))
    for username, name in PEOPLE.items():
        user = UserService().create_user(conn, username, PASSWORD, role="user")
        update_user(conn, int(user["id"]), active=True, must_change_password=False, display_name=name)


def seed_chats(conn) -> None:
    from aird.db.users import get_user_by_username
    from aird.plugins.chat import db as chat_db

    def talk(conversation: str, lines: list[tuple[str, str]]) -> None:
        for who in PEOPLE:
            conv = chat_db.get_conversation(who, conversation) or {}
            me = next((m for m in conv.get("members", []) if m["username"] == who), None)
            if me is not None and not int(me.get("accepted", 1)):
                chat_db.respond_to_request(actor=who, conversation_id=conversation, action="accept", central=conn)
        for who, text in lines:
            chat_db.insert_message(conn, username=who, conversation_id=conversation, msg_type="text",
                                   body=text, message_id=str(uuid.uuid4()))

    ids = {name: int(get_user_by_username(conn, name)["id"]) for name in PEOPLE}
    # Aird lets you add people to a group only once you have a chat with them.
    talk(chat_db.create_dm_conversation(conn, ids["ana"], ids["ben"]), [("ben", "Lunch later?"), ("ana", "Yes! 12:30.")])
    talk(chat_db.create_dm_conversation(conn, ids["ana"], ids["cleo"]), DM_LINES)
    talk(chat_db.create_group_conversation(conn, creator_username="ana", title=GROUP,
                                           member_usernames=["ben", "cleo"]), GROUP_LINES)


def seed_files(root: Path) -> None:
    from aird.core.user_storage import user_data_dir_for_username

    files = {
        "Documents/Launch plan.pdf": fake_files.pdf("Launch plan", ["Goals, owners and milestones."]),
        "Documents/Budget 2027.docx": fake_files.docx("Budget 2027", ["Travel, hardware, software."]),
        "Photos/Harbour.png": fake_files.png(640, 400, (24, 90, 160), (220, 235, 245)),
        "Photos/Sunset.png": fake_files.png(640, 400, (250, 140, 60), (40, 20, 80)),
        "Projects/harbour/app.py": b'def greet(name: str) -> str:\n    return f"Hello, {name}!"\n',
        "Launch notes.md": b"# Launch notes\n\n- Photos first\n- Then the list\n- Call at ten\n",
        "Roadmap.md": b"# Roadmap\n\n1. Harbour launch\n2. Offsite\n",
        "checklist.txt": b"book the room\nsend the invites\n",
    }
    base = Path(user_data_dir_for_username("ana", root_dir=str(root), multi_user=True))
    for rel, data in files.items():
        target = base / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def main() -> None:
    if os.environ.get("AIRD_DEMO") != "1":
        sys.exit("demo seed: refusing to run without AIRD_DEMO=1; use npm run demo:record")
    logging.basicConfig(level=logging.WARNING)
    root = Path(sys.argv[1]).resolve()
    conn = open_aird(root)
    seed_people(conn)
    now = datetime.now(timezone.utc)
    staging.seed_lists(now)
    staging.seed_polls(now)
    seed_chats(conn)
    seed_files(root)
    conn.close()


if __name__ == "__main__":
    main()
