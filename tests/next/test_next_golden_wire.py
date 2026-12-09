"""Golden: the frames the server sends and the frame types it handles, as main has them.

The chat socket (chat, Secure Chat, calls), notifications and web push, and
P2P signalling: old pages, the new app and the Android app all speak these.
scripts/record-golden.sh records them from main into
tests/next/golden/server_frames.json (GOLDEN_RECORD=1, GOLDEN_FROM=<main's tree>).
Today's code may add frames and keys but not drop or rename any.
"""

from __future__ import annotations

import ast
import json
import os
import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).resolve().parent / "golden" / "server_frames.json"
RECORDING = os.environ.get("GOLDEN_RECORD") == "1"
FILES = (
    "aird/plugins/chat/*.py",
    "aird/notifications/*.py",
    "aird/pwa/*.py",
    "aird/handlers/p2p_handlers.py",
    "aird/services/p2p_service.py",
)
WIRE_TYPE = re.compile(r"^[a-z][a-z0-9]*(?:[_.:-][a-z0-9]+)*$")


def _text(node: ast.AST | None) -> str | None:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _is_type_ref(node: ast.AST) -> bool:
    if isinstance(node, ast.Name):
        return node.id == "type" or node.id.endswith("_type")
    if isinstance(node, ast.Subscript):
        return _text(node.slice) == "type"
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get":
        return bool(node.args) and _text(node.args[0]) == "type"
    return False


def _strings(node: ast.AST) -> list[str]:
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        return [value for value in (_text(item) for item in node.elts) if value]
    value = _text(node)
    return [value] if value else []


class _Finder(ast.NodeVisitor):
    def __init__(self) -> None:
        self.sends: dict[str, set[str]] = {}
        self.handles: set[str] = set()

    def _frame(self, frame_type: str | None, keys: list[str]) -> None:
        if frame_type and WIRE_TYPE.match(frame_type):
            self.sends.setdefault(frame_type, set()).update(keys)

    def visit_Dict(self, node: ast.Dict) -> None:
        keys = ["**" if key is None else (_text(key) or "[computed]") for key in node.keys]
        if "type" in keys:
            self._frame(_text(node.values[keys.index("type")]), keys)
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        if isinstance(node.func, ast.Name) and node.func.id == "dict":
            keys = ["**" if kw.arg is None else kw.arg for kw in node.keywords]
            if "type" in keys:
                self._frame(_text(node.keywords[keys.index("type")].value), keys)
        self.generic_visit(node)

    def visit_Compare(self, node: ast.Compare) -> None:
        if len(node.ops) == 1 and isinstance(node.ops[0], (ast.Eq, ast.NotEq, ast.In, ast.NotIn)):
            left, right = node.left, node.comparators[0]
            if _is_type_ref(left):
                self.handles.update(_strings(right))
            elif _is_type_ref(right):
                self.handles.update(_strings(left))
        self.generic_visit(node)

    def visit_Match(self, node: ast.Match) -> None:
        if _is_type_ref(node.subject):
            for case in node.cases:
                pattern = case.pattern
                if isinstance(pattern, ast.MatchValue) and _text(pattern.value):
                    self.handles.add(pattern.value.value)
        self.generic_visit(node)


def inventory_of(source: str) -> dict:
    finder = _Finder()
    finder.visit(ast.parse(source))
    return {
        "sends": {frame: sorted(keys) for frame, keys in sorted(finder.sends.items())},
        "handles": sorted(finder.handles),
    }


def inventory(root: Path) -> dict:
    files = sorted({path for pattern in FILES for path in root.glob(pattern) if path.name != "__init__.py" or path.stat().st_size})
    return {path.relative_to(root).as_posix(): inventory_of(path.read_text(encoding="utf-8")) for path in files}


def lost(recorded: dict, current: dict) -> list[str]:
    gone = []
    for name, before in recorded.items():
        now = current.get(name)
        if now is None:
            gone.append(f"{name}: file is gone")
            continue
        for frame, keys in before["sends"].items():
            if frame not in now["sends"]:
                gone.append(f"{name}: no longer sends {frame}")
            else:
                gone.extend(f'{name}: {frame} lost "{key}"' for key in keys if key not in now["sends"][frame])
        gone.extend(f'{name}: no longer handles "{value}"' for value in before["handles"] if value not in now["handles"])
    return gone


@pytest.mark.skipif(not RECORDING, reason="records only with GOLDEN_RECORD=1 (scripts/record-golden.sh)")
def test_record_from_main():
    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(json.dumps(inventory(Path(os.environ["GOLDEN_FROM"])), indent=2, sort_keys=True) + "\n", encoding="utf-8")


@pytest.mark.skipif(RECORDING, reason="checks only outside recording")
def test_server_still_sends_and_handles_every_frame():
    assert lost(json.loads(FIXTURE.read_text(encoding="utf-8")), inventory(REPO)) == []


def test_the_finder_notices_dropped_frames_keys_and_handlers():
    before = {
        "x.py": inventory_of(
            "def f(hub, data, msg_type):\n"
            "    hub.send({'type': 'chat_message', 'conversation_id': 1, **extra})\n"
            "    send(dict(type='call_invite', call_id=2))\n"
            "    if msg_type == 'chat_send': pass\n"
            "    elif data.get('type') in ('call_accept', 'call_end'): pass\n"
            "    match data['type']:\n"
            "        case 'enhanced_join': pass\n"
        )
    }
    assert before["x.py"] == {
        "sends": {"call_invite": ["call_id", "type"], "chat_message": ["**", "conversation_id", "type"]},
        "handles": ["call_accept", "call_end", "chat_send", "enhanced_join"],
    }
    after = {"x.py": inventory_of("hub.send({'type': 'chat_message', 'conversation_id': 1})\nif t_type == 'chat_send': pass\n")}
    assert lost(before, after) == [
        "x.py: no longer sends call_invite",
        'x.py: chat_message lost "**"',
        'x.py: no longer handles "call_accept"',
        'x.py: no longer handles "call_end"',
        'x.py: no longer handles "enhanced_join"',
    ]
    assert lost(before, {}) == ["x.py: file is gone"]
