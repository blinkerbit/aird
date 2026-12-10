"""
Unit tests for WebSocketStatsHandler in aird.handlers.admin_handlers.
"""

import json
from unittest.mock import patch, MagicMock

from aird.handlers.admin_handlers import WebSocketStatsHandler


class TestWebSocketStatsHandler:
    """Test WebSocketStatsHandler functionality"""

    def setup_method(self):
        """Setup test fixtures"""
        self.mock_app = MagicMock()
        self.mock_request = MagicMock()
        self.mock_app.settings = {"login_url": "/login"}
        self.mock_request.connection = MagicMock()
        self.mock_request.connection.context = MagicMock()

    def test_get_not_admin_user_returns_403(
        self, mock_tornado_app, mock_tornado_request
    ):
        """Test WebSocketStatsHandler GET returns 403 when user is not admin"""
        handler = WebSocketStatsHandler(mock_tornado_app, mock_tornado_request)

        with patch.object(
            handler,
            "get_current_user",
            return_value={"username": "user", "role": "user"},
        ), patch.object(handler, "is_admin_user", return_value=False), patch.object(
            handler, "set_status"
        ) as mock_set_status, patch.object(
            handler, "write"
        ) as mock_write:

            handler.get()

            # Should return 403 Forbidden
            mock_set_status.assert_called_once_with(403)
            assert mock_write.called
            call_args = mock_write.call_args
            if call_args:
                assert call_args[0][0] == "Forbidden"

    def test_get_admin_user_returns_stats(self, mock_tornado_app, mock_tornado_request):
        """Test WebSocketStatsHandler GET returns WebSocket statistics"""
        handler = WebSocketStatsHandler(mock_tornado_app, mock_tornado_request)

        # Mock connection managers
        mock_feature_manager = MagicMock()
        mock_feature_manager.get_stats.return_value = {
            "total_connections": 5,
            "max_connections": 50,
        }

        mock_stream_manager = MagicMock()
        mock_stream_manager.get_stats.return_value = {
            "total_connections": 8,
            "max_connections": 200,
        }

        mock_search_manager = MagicMock()
        mock_search_manager.get_stats.return_value = {
            "total_connections": 3,
            "max_connections": 100,
        }

        with patch.object(
            handler,
            "get_current_user",
            return_value={"username": "admin", "role": "admin"},
        ), patch.object(handler, "is_admin_user", return_value=True), patch(
            "aird.handlers.admin_handlers.FeatureFlagSocketHandler"
        ) as mock_feature_handler, patch(
            "aird.handlers.admin_handlers.FileStreamHandler"
        ) as mock_stream_handler, patch(
            "aird.handlers.admin_handlers.SuperSearchWebSocketHandler"
        ) as mock_search_handler, patch.object(
            handler, "set_header"
        ) as mock_set_header, patch.object(
            handler, "write"
        ) as mock_write:

            mock_feature_handler.connection_manager = mock_feature_manager
            mock_stream_handler.connection_manager = mock_stream_manager
            mock_search_handler.connection_manager = mock_search_manager

            handler.get()

            # Should set JSON content type
            mock_set_header.assert_called_once_with("Content-Type", "application/json")

            # Should write JSON stats
            assert mock_write.called
            call_args = mock_write.call_args
            if call_args:
                written_data = call_args[0][0]
                stats = json.loads(written_data)

                assert "feature_flags" in stats
                assert "file_streaming" in stats
                assert "super_search" in stats
                assert "timestamp" in stats
                assert stats["feature_flags"]["total_connections"] == 5
                assert stats["file_streaming"]["total_connections"] == 8
                assert stats["super_search"]["total_connections"] == 3
