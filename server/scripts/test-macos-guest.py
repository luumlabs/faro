#!/usr/bin/env python3
"""Check the Faro guest protocol independently of virtual hardware and guest consent."""
from pathlib import Path
import base64
import json
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy/desktop"))
from macos_guest import MacGuest, Refused


class Provider(MacGuest):
    """The same responses as terminal-mac's CLI and MCP, with a controllable desktop."""
    def __init__(self):
        super().__init__("/fixture/terminal-mac", "work")
        self.image = b"\xff\xd8\xffguest\xff\xd9"
        self.granted = True
        self.pid = 12
        self.sent = []
        self.timeout_on_input = False

    def call(self, args, data=None, limit=32768):
        if args == ["status", "work"]:
            return json.dumps(dict(state="running", name="work", pid=str(self.pid))).encode()
        if args[0] == "action":
            return json.dumps(dict(pid="99", width="1280", height="800", screenRecording="true",
                                   accessibility="true" if self.granted else "false")).encode()
        assert args == ["mcp", "work"]
        hello, ready, req = map(json.loads, data.splitlines())
        assert hello["method"] == "initialize" and ready["method"] == "notifications/initialized"
        params = req["params"]
        if params["name"] == "screenshot":
            content = [dict(type="image", mimeType="image/jpeg", data=base64.b64encode(self.image).decode()),
                       dict(type="text", text="Screen: 1280×800. Use these pixel coordinates.")]
        else:
            self.sent.append(params)
            if self.timeout_on_input:
                raise subprocess.TimeoutExpired(args, 3)
            content = [dict(type="text", text="Done.")]
        return (json.dumps(dict(id=1, result=dict(serverInfo=dict(name="terminal-mac")))) + "\n" +
                json.dumps(dict(id=2, result=dict(content=content)))).encode()


class GuestChecks(unittest.TestCase):
    def setUp(self):
        self.desk = Provider()
        self.chat = "chat:test"
        self.status = self.desk.handle(dict(op="status"))
        self.assertEqual(self.status["platform"], "macos")
        self.desk.handle(dict(op="handoff", actor="owner", holder=self.chat, session=self.status["session"], revision=0))
        self.frame = self.desk.handle(dict(op="observe", actor=self.chat))

    def action(self, kind, **args):
        return dict(op="act", actor=self.chat, id="one", session=self.frame["session"],
                    frame=self.frame["frame"], action=dict(kind=kind, **args))

    def test_watch_input_and_acknowledgement_after_reconnect(self):
        watched = self.desk.handle(dict(op="watch", actor="person:" + "a" * 64, holder=self.chat))
        self.assertEqual(watched["image"], self.frame["image"])
        request = self.action("text", text="Faro — ñ\n--help")
        self.assertFalse(self.desk.handle(request)["duplicate"])
        self.assertTrue(self.desk.handle(dict(request, deadline=9999999999999))["duplicate"])
        self.assertEqual(self.desk.sent, [dict(name="type", arguments={"text": "Faro — ñ\n--help"})])

    def test_changed_screen_and_expired_actions_do_not_send_input(self):
        self.desk.image = b"\xff\xd8\xffanother window\xff\xd9"
        with self.assertRaisesRegex(Refused, "observe_again"):
            self.desk.handle(self.action("key", key="cmd+s"))
        self.frame = self.desk.handle(dict(op="observe", actor=self.chat))
        with self.assertRaisesRegex(Refused, "observe_again"):
            self.desk.handle(dict(self.action("click", x=18, y=31), id="late", deadline=1))
        self.assertFalse(self.desk.sent)

    def test_helper_restart_and_permission_revocation_release_control(self):
        self.desk.granted = False
        with self.assertRaisesRegex(Refused, "guest_permissions"):
            self.desk.handle(self.action("click", x=1, y=1))
        self.desk.granted = True
        status = self.desk.handle(dict(op="status"))
        self.assertEqual(status["holder"], "owner")
        self.assertNotEqual(status["session"], self.status["session"])
        self.desk.pid += 1
        self.assertNotEqual(self.desk.handle(dict(op="status"))["session"], status["session"])
        self.assertFalse(self.desk.sent)

    def test_uncertain_dispatch_is_not_retried_and_new_input_waits_for_expiry(self):
        self.desk.timeout_on_input = True
        req = self.action("scroll", x=20, y=35, steps=2)
        with patch("time.monotonic", return_value=50):
            with self.assertRaisesRegex(Refused, "outcome_unknown"):
                self.desk.handle(req)
            with self.assertRaisesRegex(Refused, "outcome_unknown"):
                self.desk.handle(dict(op="status"))
        with patch("time.monotonic", return_value=82):
            with self.assertRaisesRegex(Refused, "outcome_unknown"):
                self.desk.handle(req)
        self.assertEqual(self.desk.sent, [dict(name="scroll", arguments=dict(x=20, y=35, dy=-96))])


if __name__ == "__main__":
    unittest.main()
