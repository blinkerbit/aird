#!/usr/bin/env python3
"""Set every user's storage usage from what is on disk (files plus chat attachments).

Usage counting used to run only while the storage-quotas setting was on, so counters can be
behind. With --sweep, first delete orphaned chat attachments: files in a user's chat store
(.aird-chats/c/<conv>/) that no message of theirs references any more — left behind when a
conversation was deleted (that path never cleaned them up). Then the recount reflects the real
size. Dry run by default; --apply writes the counters and performs the sweep. Safe while Aird
is up, but run it when chat is quiet so an in-flight upload isn't mistaken for an orphan.

  recount_usage.py                 # show counted vs on-disk, change nothing
  recount_usage.py --apply         # write the counters from disk
  recount_usage.py --sweep         # also show what the sweep would delete
  recount_usage.py --apply --sweep # delete orphans, then write corrected counters
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3

DB = os.path.expanduser("~/.local/share/aird/aird.sqlite3")
ROOT = "/opt/aird-home"
PARTS = ("data", ".aird-chats")
CHAT_STORE = ".aird-chats"


def tree_bytes(path: str) -> int:
    total = 0
    for base, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(base, name)).st_size
            except OSError:
                pass
    return total


def _referenced_rels(mailbox: str, username: str) -> set[str]:
    """Chat-store paths (relative to the user's home) that a message of theirs still points at."""
    refs: set[str] = set()
    try:
        conn = sqlite3.connect(f"file:{mailbox}?mode=ro", uri=True)
    except sqlite3.Error:
        return refs
    try:
        rows = conn.execute("SELECT sender_username, metadata_json FROM messages").fetchall()
    except sqlite3.Error:
        return refs
    finally:
        conn.close()
    for sender, meta in rows:
        try:
            md = json.loads(meta or "{}")
        except (TypeError, ValueError):
            continue
        atts = md.get("attachments")
        if not isinstance(atts, list):
            atts = [md] if md.get("owner_rel") else []
        for att in atts:
            if not isinstance(att, dict):
                continue
            if str(att.get("owner_username") or sender) != username:
                continue
            rel = str(att.get("owner_rel") or "").replace("\\", "/").lstrip("/")
            if rel.startswith(f"{CHAT_STORE}/"):
                refs.add(rel)
    return refs


def orphans(home: str, username: str) -> list[tuple[str, int]]:
    """Files under .aird-chats/c/ that no message of the user's references: (abs path, size)."""
    cdir = os.path.join(home, CHAT_STORE, "c")
    if not os.path.isdir(cdir):
        return []
    refs = _referenced_rels(os.path.join(home, CHAT_STORE, "mailbox.sqlite3"), username)
    out = []
    for base, _dirs, files in os.walk(cdir):
        for name in files:
            abs_path = os.path.join(base, name)
            rel = f"{CHAT_STORE}/" + os.path.relpath(abs_path, os.path.join(home, CHAT_STORE)).replace("\\", "/")
            if rel not in refs:
                try:
                    out.append((abs_path, os.lstat(abs_path).st_size))
                except OSError:
                    pass
    return out


def sweep(home: str, username: str, apply: bool) -> int:
    freed = 0
    for abs_path, size in orphans(home, username):
        freed += size
        if apply:
            try:
                os.remove(abs_path)
            except OSError:
                freed -= size
    if apply:
        cdir = os.path.join(home, CHAT_STORE, "c")
        for base, dirs, files in os.walk(cdir, topdown=False):
            if base != cdir and not dirs and not files:
                try:
                    shutil.rmtree(base)
                except OSError:
                    pass
    return freed


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--sweep", action="store_true", help="delete orphaned chat attachments first")
    ap.add_argument("--db", default=DB)
    ap.add_argument("--root", default=ROOT)
    args = ap.parse_args()
    conn = sqlite3.connect(args.db, timeout=30)
    total_freed = 0
    for username, used in conn.execute("SELECT username, COALESCE(used_bytes, 0) FROM users ORDER BY username").fetchall():
        home = os.path.join(args.root, username)
        freed = sweep(home, username, args.apply) if args.sweep else 0
        total_freed += freed
        actual = sum(tree_bytes(os.path.join(home, part)) for part in PARTS)
        note = f"  swept {freed:>12,}" if args.sweep else ""
        print(f"{username:14} counted {used:>14,}  on disk {actual:>14,}{note}")
        if args.apply and actual != used:
            with conn:
                conn.execute("UPDATE users SET used_bytes = ? WHERE username = ?", (actual, username))
    if args.sweep:
        print(f"{'orphans ' + ('freed' if args.apply else 'to free'):14} {total_freed:>14,}")
    if args.apply:
        print("written")


if __name__ == "__main__":
    main()
