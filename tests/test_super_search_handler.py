import asyncio
import json
import pytest
from unittest.mock import patch, MagicMock, AsyncMock
from tests.handler_helpers import _default_services
from aird.handlers.api_handlers import SuperSearchWebSocketHandler
from aird.core.input_validation import validate_super_search_glob
from aird.db.sessions import SESSION_COOKIE_NAME


class TestSuperSearchWebSocketHandler:
    def setup_method(self):
        self.mock_app = MagicMock()
        self.mock_request = MagicMock()
        self.mock_request.path = "/search"
        self.mock_app.settings = {"cookie_secret": "test_secret", "services": _default_services()}
        # Mock connection manager to avoid side effects
        self.mock_cm = MagicMock()
        self.mock_cm.add_connection.return_value = True
        SuperSearchWebSocketHandler.connection_manager = self.mock_cm

    @pytest.mark.asyncio
    async def test_auth_success_cookie(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        session_id = "test-session-id"
        self.mock_app.settings["db_conn"] = MagicMock()
        handler.get_secure_cookie = MagicMock(
            side_effect=lambda name: (
                session_id.encode() if name == SESSION_COOKIE_NAME else None
            )
        )
        with patch(
            "aird.handlers.base_handler.get_user_by_username",
            return_value={"username": "user", "active": True},
        ), patch(
            "aird.db.sessions.get_session",
            return_value={"username": "user", "id": session_id},
        ), patch("aird.db.sessions.touch_session"):
            user = handler.get_current_user()
            assert user["username"] == "user"
            assert user["_session_id"] == session_id

    @pytest.mark.asyncio
    async def test_auth_success_token(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_secure_cookie = MagicMock(return_value=None)

        handler.request.headers = {"Authorization": "Bearer valid_token"}

        with patch("aird.config.ACCESS_TOKEN", "valid_token"):
            user = handler.get_current_user()
            assert user["username"] == "token_user"

    @pytest.mark.asyncio
    async def test_open_auth_failed(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_current_user = MagicMock(return_value=None)

        with patch.object(handler, "close") as mock_close, patch.object(
            handler, "write_message"
        ) as mock_write:
            handler.open()
            mock_close.assert_called_with(code=1008, reason="Authentication required")
            mock_write.assert_called()  # Sends auth_required message

    @pytest.mark.asyncio
    async def test_search_execution(self, tmp_path):
        handler = await self._search(tmp_path, {"file.txt": "line with search_text\n"}, "*.txt", "search_text")

        # search_start, match and the end
        assert handler.write_message.call_count >= 3
        match = self._get_messages(handler, "match")[0]
        assert match["file_path"] == "file.txt"
        assert match["line_content"] == "line with search_text"

    @pytest.mark.asyncio
    async def test_on_message_rejects_parent_dir_pattern(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_current_user = MagicMock(return_value={"username": "user"})
        handler.perform_search = AsyncMock()
        handler.write_message = MagicMock()

        msg = json.dumps(
            {"pattern": "foo/../../etc/passwd", "search_text": "x"}
        )
        await handler.on_message(msg)
        handler.perform_search.assert_not_called()
        handler.write_message.assert_called()
        payload = json.loads(handler.write_message.call_args[0][0])
        assert payload["type"] == "error"

    @pytest.mark.asyncio
    async def test_on_message_start_search(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_current_user = MagicMock(return_value={"username": "user"})
        handler.perform_search = AsyncMock()

        message = json.dumps({"pattern": "*.txt", "search_text": "foo"})
        await handler.on_message(message)

        handler.perform_search.assert_called_with("*.txt", "foo", "content")

    @pytest.mark.asyncio
    async def test_search_no_matches(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_current_user = MagicMock(return_value={"username": "user"})
        handler.write_message = MagicMock()

        with patch("os.walk", return_value=[]), patch("pathlib.Path"):

            await handler.perform_search("*.txt", "foo")

            calls = handler.write_message.call_args_list
            no_match_call = next((c for c in calls if "no_files" in c[0][0]), None)
            assert no_match_call is not None
            data = json.loads(no_match_call[0][0])
            assert data["type"] == "no_files"
            assert "files_searched" in data

    @pytest.mark.asyncio
    async def test_search_cancellation(self):
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_current_user = MagicMock(return_value={"username": "user"})
        handler.write_message = MagicMock()
        handler.stop_event.set()

        with pytest.raises(asyncio.CancelledError):
            await handler.perform_search("*.txt", "foo")

        calls = handler.write_message.call_args_list
        cancelled_call = next((c for c in calls if "cancelled" in c[0][0]), None)
        assert cancelled_call is not None

    # ----------------------------------------------------------------
    # Scanning ticker & completion message tests
    # ----------------------------------------------------------------

    async def _search(self, root, files, pattern, text):
        """Run a search over real files under *root* and return the handler."""
        for name, content in files.items():
            (root / name).write_text(content, encoding="utf-8")
        handler = SuperSearchWebSocketHandler(self.mock_app, self.mock_request)
        handler.get_current_user = MagicMock(return_value={"username": "user"})
        handler.write_message = MagicMock()
        with patch("aird.handlers.api_handlers.get_user_root", return_value=str(root)):
            await handler.perform_search(pattern, text)
        return handler

    def _get_messages(self, handler, msg_type=None):
        """Extract parsed JSON messages from write_message calls, optionally filtered by type."""
        msgs = []
        for c in handler.write_message.call_args_list:
            try:
                data = json.loads(c[0][0])
                if msg_type is None or data.get("type") == msg_type:
                    msgs.append(data)
            except (json.JSONDecodeError, IndexError):
                pass
        return msgs

    @pytest.mark.asyncio
    async def test_scanning_message_sent_for_each_matching_file(self, tmp_path):
        """Backend sends a 'scanning' message for every file that matches the glob."""
        handler = await self._search(tmp_path, {"a.txt": "nothing here\n", "b.txt": "nothing here\n", "c.py": ""}, "*.txt", "needle")

        scanning_msgs = self._get_messages(handler, "scanning")
        # c.py may also show up once, as the walk's first-visited liveness tick,
        # depending on the order the file system lists the folder.
        scanned_paths = sorted(m["file_path"] for m in scanning_msgs if m["file_path"].endswith(".txt"))
        assert scanned_paths == ["a.txt", "b.txt"]

    @pytest.mark.asyncio
    async def test_scanning_message_contains_files_searched_counter(self, tmp_path):
        handler = await self._search(tmp_path, {"x.txt": "no match\n", "y.txt": "no match\n"}, "*.txt", "needle")

        scanning_msgs = self._get_messages(handler, "scanning")
        counters = [m["files_searched"] for m in scanning_msgs]
        assert counters == [1, 2]

    @pytest.mark.asyncio
    async def test_walk_progress_tick_for_skipped_files(self, tmp_path):
        """Files that skip the glob still emit periodic 'scanning' (first visited + throttle)."""
        handler = await self._search(tmp_path, {"readme.md": "", "notes.md": ""}, "*.txt", "needle")

        scanning_msgs = self._get_messages(handler, "scanning")
        assert len(scanning_msgs) >= 1
        assert scanning_msgs[0]["type"] == "scanning"
        assert scanning_msgs[0]["file_path"] in ("readme.md", "notes.md")

    @pytest.mark.asyncio
    async def test_search_complete_message_on_matches(self, tmp_path):
        handler = await self._search(tmp_path, {"data.txt": "hello needle world\n"}, "*.txt", "needle")

        complete_msgs = self._get_messages(handler, "search_complete")
        assert len(complete_msgs) == 1
        assert complete_msgs[0]["matches"] == 1
        assert complete_msgs[0]["files_searched"] == 1

    @pytest.mark.asyncio
    async def test_no_files_message_when_zero_matches(self, tmp_path):
        handler = await self._search(tmp_path, {"data.txt": "nothing relevant\n"}, "*.txt", "needle")

        no_files_msgs = self._get_messages(handler, "no_files")
        assert len(no_files_msgs) == 1
        assert no_files_msgs[0]["files_searched"] == 1
        assert "message" in no_files_msgs[0]

    @pytest.mark.asyncio
    async def test_message_order_scanning_before_match(self, tmp_path):
        """For a matching file, scanning message should appear before the match message."""
        handler = await self._search(tmp_path, {"log.txt": "found needle here\n"}, "*.txt", "needle")

        all_msgs = self._get_messages(handler)
        types = [m["type"] for m in all_msgs]
        scanning_idx = types.index("scanning")
        match_idx = types.index("match")
        assert scanning_idx < match_idx

    @pytest.mark.asyncio
    async def test_search_start_is_first_message(self, tmp_path):
        handler = await self._search(tmp_path, {"f.txt": "x\n"}, "*.txt", "needle")

        all_msgs = self._get_messages(handler)
        assert all_msgs[0]["type"] == "search_start"
        assert all_msgs[0]["pattern"] == "*.txt"
        assert all_msgs[0]["search_text"] == "needle"


class TestValidateSuperSearchGlob:
    """Server-side rejects patterns that mimic absolute paths or traversal."""

    def test_allows_plain_globs(self):
        assert validate_super_search_glob("**/*.py") is None
        assert validate_super_search_glob("subdir/**/*.txt") is None

    def test_rejects_parent_segment(self):
        assert validate_super_search_glob("../outside") is not None
        assert validate_super_search_glob(r"a\..\b\c") is not None

    def test_rejects_unc(self):
        assert validate_super_search_glob("//srv/share/**/*.log") is not None

    def test_rejects_windows_drive(self):
        assert validate_super_search_glob("C:/Windows/*.ini") is not None
