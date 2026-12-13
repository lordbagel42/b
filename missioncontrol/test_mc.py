"""Offline checks: uv run --with textual python -m unittest missioncontrol.test_mc"""

import unittest
from unittest.mock import Mock, patch

from missioncontrol import mc


class RefreshTests(unittest.TestCase):
    def test_independent_refresh_and_recovery(self):
        app = mc.MissionControl()
        app.query_one = Mock()
        app.connected = False
        self.assertIn("no data yet", app.render_todo().plain)
        self.assertNotIn("board empty", app.render_todo().plain)
        with patch.object(mc, "time") as clock:
            clock.monotonic.return_value = 0
            app._apply_snapshot({"tasks": [{"title": "Review changes"}]})
            clock.monotonic.return_value = 60
            app._apply_snapshot({"boardError": "Unavailable"})
            self.assertIn("Review changes", app.render_todo().plain)
            self.assertIn("Unavailable", app.render_todo().plain)
            self.assertNotIn("offline", app.render_fleet().plain)
            app.connected = False
            app.last_voice = 63
            clock.monotonic.return_value = 65
            self.assertIn("updated 5s ago", app.render_fleet().plain)
            self.assertIn("updated 5s ago", app.render_events().plain)
            self.assertIn("updated 1m 05s ago", app.render_todo().plain)
            self.assertIn("updated 2s ago", app.render_voice().plain)
            app._apply_snapshot({"tasks": []})
            self.assertNotIn("offline", app.render_todo().plain)
            self.assertIn("board empty", app.render_todo().plain)
            self.assertNotIn("offline", app.render_fleet().plain)
