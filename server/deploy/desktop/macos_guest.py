#!/usr/bin/env python3
"""Connect Faro Server to one terminal-mac guest. No host display or input API is used."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
from tempfile import TemporaryFile

from desktop_session import DesktopSession, Refused, require, serve

MAX_JPEG = 2 * 1024 * 1024


class MacGuest(DesktopSession):
    def __init__(self, executable, machine):
        super().__init__()
        self.executable = executable
        self.machine = machine
        self.uncertain_until = 0
        self.identity = None
        self.size = None

    def call(self, args, data=None, limit=32768):
        # Input text goes through stdin. A private, unlinked file bounds memory for provider output.
        with TemporaryFile() as output:
            subprocess.run([self.executable, *args], input=data or b"", stdout=output,
                           stderr=subprocess.DEVNULL, timeout=3, check=True)
            output.seek(0)
            reply = output.read(limit + 1)
        require(len(reply) <= limit, "outcome_unknown")
        return reply

    def probe(self):
        host = json.loads(self.call(["status", self.machine]))
        require(host.get("state") == "running" and host.get("name") == self.machine, "guest_unavailable")
        guest = json.loads(self.call(["action", self.machine, "status", "--timeout", "2"]))
        require(guest.get("screenRecording") == "true" and guest.get("accessibility") == "true", "guest_permissions")
        width, height = int(guest["width"]), int(guest["height"])
        require(0 < width <= 4096 and 0 < height <= 4096 and width * height <= 8294400, "guest_unavailable")
        identity = (int(host["pid"]), int(guest["pid"]))
        require(all(pid > 0 for pid in identity), "guest_unavailable")
        return identity, (width, height)

    def refresh(self):
        try:
            identity, size = self.probe()
        except (Refused, OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError) as exc:
            # Withdrawing permission, logging out or stopping the VM cancels all leases and frames.
            if self.identity is not None:
                super().__init__()
            self.identity = self.size = None
            if isinstance(exc, Refused):
                raise
            raise Refused("guest_unavailable") from exc
        if identity != self.identity or size != self.size:
            super().__init__()
        self.identity, self.size = identity, size

    def handle(self, req):
        require(time.monotonic() >= self.uncertain_until, "outcome_unknown")
        self.refresh()
        return super().handle(req)

    def state(self):
        return dict(platform="macos", session=self.session, revision=self.revision, holder=self.holder,
                    width=self.size[0], height=self.size[1])

    def geometry(self):
        return (*self.size, *self.identity)

    def tool(self, name, arguments):
        initialize = dict(jsonrpc="2.0", id=1, method="initialize", params={
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "Faro", "version": "1"}})
        ready = dict(jsonrpc="2.0", method="notifications/initialized")
        request = dict(jsonrpc="2.0", id=2, method="tools/call", params=dict(name=name, arguments=arguments))
        data = "".join(json.dumps(msg, separators=(",", ":")) + "\n" for msg in (initialize, ready, request))
        lines = self.call(["mcp", self.machine], data.encode(), 3 * 1024 * 1024).splitlines()
        require(len(lines) == 2, "outcome_unknown")
        hello, response = map(json.loads, lines)
        require(hello.get("id") == 1 and hello.get("result", {}).get("serverInfo", {}).get("name") == "terminal-mac",
                "outcome_unknown")
        result = response.get("result") or {}
        require(response.get("id") == 2 and result.get("isError") is not True and isinstance(result.get("content"), list),
                "outcome_unknown")
        return result["content"]

    def capture(self):
        before = self.geometry()
        blocks = self.tool("screenshot", {})
        images = [b for b in blocks if b.get("type") == "image" and b.get("mimeType") == "image/jpeg"]
        require(len(images) == 1, "observe_again")
        jpeg = base64.b64decode(images[0]["data"], validate=True)
        require(4 < len(jpeg) <= MAX_JPEG and jpeg.startswith(b"\xff\xd8\xff") and jpeg.endswith(b"\xff\xd9"), "observe_again")
        dimensions = f"Screen: {self.size[0]}×{self.size[1]}."
        require(any(b.get("type") == "text" and str(b.get("text", "")).startswith(dimensions) for b in blocks), "observe_again")
        self.refresh()
        require(self.geometry() == before, "observe_again")
        return before, "", jpeg

    @staticmethod
    def encode(image):
        return base64.b64encode(image).decode("ascii")

    @staticmethod
    def fingerprint(image):
        return hashlib.sha256(image).digest()

    def perform(self, action, geometry, image):
        kind = action.get("kind")
        if kind == "text":
            value = action.get("text")
            require(isinstance(value, str) and 0 < len(value) <= 4000 and "\0" not in value)
            name, args = "type", {"text": value}
        elif kind == "key":
            key = action.get("key")
            require(isinstance(key, str) and re.fullmatch(r"(?:[a-zA-Z0-9_]{1,16}\+){0,3}[a-zA-Z0-9_]{1,16}", key))
            name, args = "key", {"key": key.lower()}
        elif kind in ("click", "scroll"):
            x, y = action.get("x"), action.get("y")
            require(type(x) is int and type(y) is int and 0 <= x < geometry[0] and 0 <= y < geometry[1])
            name, args = kind, dict(x=x, y=y)
            if kind == "click":
                button = action.get("button", "left")
                require(button in ("left", "right"))
                args["button"] = button
            else:
                steps = action.get("steps")
                require(type(steps) is int and 0 < abs(steps) <= 12)
                args["dy"] = -steps * 48
        else:
            raise Refused("invalid_request")
        # The provider has no focused-window identifier. Check the entire visible image before all input.
        current, _, picture = self.capture()
        require(current == geometry and image == picture, "observe_again")
        self.check_deadline()
        try:
            self.tool(name, args)
        except (Refused, OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
            # The helper can pick up a posted action after its caller times out. Its longest TTL is 30 s.
            self.uncertain_until = time.monotonic() + 31
            raise Refused("outcome_unknown")


def private_folder(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SystemExit(f"Faro needs an owner-only directory: {path}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--terminal-mac", required=True, type=Path)
    parser.add_argument("--machine", required=True)
    parser.add_argument("--socket", required=True, type=Path)
    args = parser.parse_args()
    if sys.platform != "darwin" or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", args.machine):
        parser.error("Use a named virtual Mac on an Apple silicon host.")
    if not args.terminal_mac.is_absolute() or not args.terminal_mac.is_file() or not os.access(args.terminal_mac, os.X_OK):
        parser.error("Provide the absolute path to the installed terminal-mac executable.")
    if not args.socket.is_absolute() or len(os.fsencode(args.socket)) > 103:
        parser.error("Provide a local Unix socket path of at most 103 bytes.")
    private_folder(args.socket.parent)
    store = Path(os.environ.get("TERMINAL_MAC_HOME", Path.home() / "Library/Application Support/terminal-mac"))
    machine = store / "machines" / args.machine
    if not (machine / "machine.json").is_file():
        parser.error("Create and configure this virtual Mac first.")
    # Prevent two Faro bases from independently granting control of the same VM.
    lock = os.open(machine / "faro-control.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        parser.error("Another Faro bridge is already controlling this virtual Mac.")
    serve(str(args.socket), MacGuest(str(args.terminal_mac), args.machine))


if __name__ == "__main__":
    main()
