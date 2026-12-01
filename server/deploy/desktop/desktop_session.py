"""Single-writer protocol for a Faro desktop on a private Unix socket."""
from collections import OrderedDict
import hashlib
import json
import os
import re
import socket
import socketserver
import stat
import subprocess
import time
import uuid

OWNER = "owner"
PERSON_IDLE_SECONDS = 15 * 60
ID = re.compile(r"[a-zA-Z0-9_-]{1,100}")
PARTICIPANT = re.compile(r"owner|chat:[a-zA-Z0-9_-]{1,100}|person:[a-f0-9]{64}")


class Refused(Exception):
    """An error code that may cross the socket without disclosing guest data."""


def require(condition, code="invalid_request"):
    if not condition:
        raise Refused(code)


def bounded_put(store, key, value, limit):
    store[key] = value
    if len(store) > limit:
        store.popitem(last=False)


class DesktopSession:
    def __init__(self):
        self.session = uuid.uuid4().hex
        self.holder = OWNER
        self.revision = 0
        self.frames = OrderedDict()
        self.receipts = OrderedDict()
        self.latest = OrderedDict()
        self.last_person_activity = time.monotonic()
        self.deadline = None

    def check_deadline(self):
        if self.deadline is not None:
            require(time.time() * 1000 < self.deadline, "observe_again")

    def invalidate(self):
        self.frames.clear()
        self.latest.clear()

    def transfer(self, target):
        self.holder = target
        self.last_person_activity = time.monotonic()
        self.revision += 1
        self.invalidate()

    def observe(self, actor, after=None, watching=False):
        geometry, title, image = self.capture()
        signature = (geometry, title, self.fingerprint(image))
        last = self.latest.get(actor)
        if last and last[0] == after and last[1] == signature:
            return dict(**self.state(), frame=after, title=title, unchanged=True)
        frame = uuid.uuid4().hex
        bounded_put(self.latest, actor, (frame, signature), 32)
        # An operator watching must not evict the agent's newest usable observation.
        if not watching:
            frames = self.frames.setdefault(actor, OrderedDict())
            bounded_put(frames, frame, (geometry, image), 2)
        return dict(**self.state(), frame=frame, title=title, mime="image/jpeg", image=self.encode(image))

    def handle(self, req):
        require(isinstance(req, dict))
        self.deadline = req.get("deadline")
        require(self.deadline is None or type(self.deadline) is int)
        self.check_deadline()
        op, actor = req.get("op"), req.get("actor")
        if self.holder.startswith("person:") and time.monotonic() - self.last_person_activity >= PERSON_IDLE_SECONDS:
            self.transfer(OWNER)
        if op == "status":
            return self.state()
        require(isinstance(actor, str) and PARTICIPANT.fullmatch(actor))
        if op == "observe":
            require(actor in (OWNER, self.holder), "control_held")
            if actor == self.holder and actor.startswith("person:"):
                self.last_person_activity = time.monotonic()
            return self.observe(actor, req.get("after"))
        if op == "watch":
            require(actor.startswith("person:") and self.holder == req.get("holder") and self.holder.startswith("chat:"), "control_held")
            return self.observe(actor, req.get("after"), watching=True)
        require(req.get("session") == self.session, "session_changed")
        if op == "handoff":
            target = req.get("holder")
            require(actor == OWNER)
            require(isinstance(target, str) and PARTICIPANT.fullmatch(target))
            require(type(req.get("revision")) is int and req["revision"] == self.revision, "observe_again")
            self.transfer(target)
            return self.state()
        require(op == "act")
        require(actor == self.holder, "control_held")
        ident = req.get("id")
        require(isinstance(ident, str) and ID.fullmatch(ident) and isinstance(req.get("action"), dict))
        # A retry may have a new transport deadline while carrying the identical action.
        body = {key: value for key, value in req.items() if key != "deadline"}
        digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).digest()
        previous = self.receipts.get((actor, ident))
        if previous:
            prior, outcome = previous
            require(prior == digest, "request_conflict")
            require(outcome == "dispatched", outcome)
            return {"outcome": outcome, "duplicate": True}
        frame = req.get("frame")
        require(isinstance(frame, str))
        observed = self.frames.get(actor, {}).get(frame)
        require(observed and self.geometry() == observed[0], "observe_again")
        if actor.startswith("person:"):
            self.last_person_activity = time.monotonic()
        self.invalidate()
        receipt = (actor, ident)
        bounded_put(self.receipts, receipt, (digest, "outcome_unknown"), 256)
        try:
            self.check_deadline()
            self.perform(req["action"], observed[0], observed[1])
        except Refused as refusal:
            self.receipts[receipt] = (digest, str(refusal))
            raise
        self.receipts[receipt] = (digest, "dispatched")
        return {"outcome": "dispatched", "duplicate": False}


class Handler(socketserver.StreamRequestHandler):
    timeout = 3

    def handle(self):
        try:
            line = self.rfile.readline(32769)
            require(len(line) <= 32768 and line.endswith(b"\n"))
            request = json.loads(line)
            reply = {"ok": True, "result": self.server.desktop.handle(request)}
        except Refused as exc:
            reply = {"ok": False, "error": str(exc)}
        except (ValueError, RecursionError, TypeError):
            reply = {"ok": False, "error": "invalid_request"}
        except (OSError, subprocess.SubprocessError, self.server.backend_error):
            reply = {"ok": False, "error": "outcome_unknown"}
        try:
            self.wfile.write(json.dumps(reply).encode() + b"\n")
        except OSError:
            pass


def health(path):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(3)
        sock.connect(path)
        sock.sendall(b'{"op":"status"}\n')
        with sock.makefile("rb") as response:
            return json.loads(response.readline(1024)).get("ok") is True


def open_server(path, desktop, backend_error=OSError):
    if os.path.lexists(path):
        # Detect another bridge before reclaiming an unbound socket.
        if not stat.S_ISSOCK(os.lstat(path).st_mode):
            raise OSError("Invalid desktop socket.")
        try:
            health(path)
        except ConnectionRefusedError:
            os.unlink(path)
        else:
            raise OSError("Another desktop already owns this socket.")
    server = socketserver.UnixStreamServer(path, Handler)
    server.desktop = desktop
    server.backend_error = backend_error
    return server


def serve(path, desktop, backend_error=OSError):
    os.umask(0o077)
    with open_server(path, desktop, backend_error) as server:
        server.serve_forever()
