"""Wayland adapter regressions. Run with Debian's system Python and the desktop package dependencies."""
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import Mock

from PIL import Image, ImageDraw
from gi.repository import GLib

root = Path(__file__).resolve().parents[1] / "deploy"
sys.path[:0] = [str(root / "debian" / "desktop"), str(root / "desktop")]
from desktop_session import Refused
from wayland_portal import RemotePortal
from wayland_share import WaylandDesktop
from wayland_monitor import PortalMonitor


class WaylandTests(unittest.TestCase):
    def test_pointer_confirmation_needs_a_new_sample_at_the_requested_pixel(self):
        monitor = PortalMonitor.__new__(PortalMonitor)
        monitor.read = Mock(side_effect=[(1280, 800, 600, 204, 4), (1280, 800, 600, 204, 4),
                                         (1280, 800, 450, 204, 5), (1280, 800, 600, 204, 6)])
        portal = Mock()
        monitor.position_pointer(portal, 17, (600, 204), (1280, 800), (853, 533), lambda: None)
        self.assertEqual(monitor.read.call_count, 4)
        self.assertTrue(all(call.args[:3] == ("NotifyPointerMotionAbsolute", "udd", 17)
                            for call in portal.input.call_args_list))

    def test_a_pointer_that_cannot_be_confirmed_never_presses_or_scrolls(self):
        desk = WaylandDesktop.__new__(WaylandDesktop)
        desk.portal_session, desk.monitor = Mock(), Mock()
        desk.monitor.position_pointer.side_effect = Refused("observe_again")
        desk.node, desk.logical = 7, (853, 533)
        desk.stopped, desk.deadline = threading.Event(), None
        image = Image.new("RGB", (1280, 800))
        desk.sample = lambda: image
        for action in ({"kind": "click"}, {"kind": "scroll", "steps": 1}):
            with self.assertRaisesRegex(Refused, "observe_again"):
                desk.perform({**action, "x": 18, "y": 12}, image.size, image)
        desk.portal_session.input.assert_not_called()

    def test_caret_can_blink_but_changing_editor_invalidates_frame(self):
        before = Image.new("RGB", (800, 600))
        after = before.copy()
        ImageDraw.Draw(after).rectangle((55, 50, 56, 75), fill="white")
        WaylandDesktop.check_focus(before, after)
        ImageDraw.Draw(after).rectangle((250, 70, 300, 80), fill="white")
        with self.assertRaisesRegex(Refused, "observe_again"):
            WaylandDesktop.check_focus(before, after)

    def test_click_uses_monitor_coordinates_and_checks_changed_target(self):
        calls = []
        class Portal:
            clipboard = False
            def input(self, *args):
                calls.append(args)
        desk = WaylandDesktop.__new__(WaylandDesktop)
        desk.portal_session = Portal()
        desk.monitor = None
        desk.node, desk.logical = 5, (960, 540)
        desk.stopped, desk.deadline = threading.Event(), None
        frame = Image.new("RGB", (1440, 810))
        desk.sample = lambda: frame
        action = {"kind": "click", "x": 720, "y": 405}
        desk.perform(action, frame.size, frame)
        self.assertEqual(calls[0][:3], ("NotifyPointerMotionAbsolute", "udd", 5))
        self.assertAlmostEqual(calls[0][3], (720.5 * 960) / 1440)
        self.assertAlmostEqual(calls[0][4], (405.5 * 540) / 810)
        self.assertEqual([call[-1] for call in calls[1:]], [1, 0])
        previous = frame.copy()
        frame.putpixel((720, 405), (255, 255, 255))
        with self.assertRaisesRegex(Refused, "observe_again"):
            desk.perform(action, frame.size, previous)
        self.assertEqual(len(calls), 3)

    def test_text_selection_can_serve_manager_and_application_then_loses_ownership(self):
        portal = RemotePortal.__new__(RemotePortal)
        portal.session = "/test"
        portal.stopped, portal.lock = threading.Event(), threading.Lock()
        portal.clipboard = True
        data = "Faro café 🎨".encode()
        offer = (data, threading.Event(), threading.Event())
        offer[1].set()
        portal.pending_text = offer
        for serial in (17, 18):
            reader, writer = os.pipe()
            calls = []
            def call(interface, method, signature, args, fd=False):
                calls.append((method, args))
                return writer if fd else ()
            portal.call = call
            portal.write_offer("/test", serial, offer)
            with os.fdopen(reader, "rb") as stream:
                self.assertEqual(stream.read(), data)
            self.assertEqual(calls[-1], ("SelectionWriteDone", ("/test", serial, True)))
        portal.owner_changed(None, None, None, None, None, GLib.Variant("(oa{sv})",
                             ("/test", {"session_is_owner": GLib.Variant("b", False)})))
        self.assertIsNone(portal.pending_text)
        portal.clipboard = False
        with self.assertRaisesRegex(Refused, "clipboard_unavailable"):
            portal.paste("abc", self.fail, self.fail)


if __name__ == "__main__":
    unittest.main()
