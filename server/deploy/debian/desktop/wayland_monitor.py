# SPDX-License-Identifier: AGPL-3.0-only
"""Read a selected KDE monitor and confirm its pointer before pressing a button."""
import socket
import subprocess
import threading
import time
from pathlib import Path

from PIL import Image
from desktop_session import Refused, require


class PortalMonitor:
    def __init__(self, fd, node):
        self.channel, peer = socket.socketpair()
        self.channel.settimeout(1.5)
        try:
            helper = Path(__file__).with_name("faro-wayland-monitor")
            self.child = subprocess.Popen([helper, str(fd), str(node), str(peer.fileno())],
                                          pass_fds=(fd, peer.fileno()), stdin=subprocess.DEVNULL,
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            self.channel.close()
            raise
        finally:
            peer.close()
        self.reader = self.channel.makefile("rb")
        self.lock = threading.Lock()
        self.size = None

    def read(self, op):
        with self.lock:
            try:
                self.channel.sendall(op)
                fields = self.reader.readline(128).split()
                require(len(fields) == 6 and fields[0] in (op, b"N"), "guest_unavailable")
                w, h, x, y, sequence = map(int, fields[1:])
                require(fields[0] != b"N", "observe_again")
                require(0 < w <= 16384 and 0 < h <= 16384 and w * h <= 40 * 1024 * 1024, "guest_unavailable")
                if op == b"P":
                    return w, h, x, y, sequence
                pixels = self.reader.read(w * h * 4)
                require(len(pixels) == w * h * 4, "guest_unavailable")
            except (OSError, ValueError) as error:
                raise Refused("guest_unavailable") from error
        image = Image.frombytes("RGB", (w, h), pixels, "raw", "BGRX")
        image.thumbnail((1920, 1080), Image.Resampling.BILINEAR)
        self.size = image.size
        return image

    def position_pointer(self, portal, node, target, size, logical, check):
        x, y = target
        w, h = size
        def move(px, py):
            check()
            portal.input("NotifyPointerMotionAbsolute", "udd", node, px * logical[0] / w, py * logical[1] / h)
        _, _, _, _, before = self.read(b"P")
        neighbor = x - 2 if x >= w / 2 else x + 2
        move(max(.5, min(w - .5, neighbor + .5)), y + .5)
        move(x + .5, y + .5)
        until = time.monotonic() + 1.1
        next_motion = time.monotonic() + .06
        while time.monotonic() < until:
            check()
            raw_w, raw_h, actual_x, actual_y, sequence = self.read(b"P")
            if sequence > before and actual_x >= 0 and actual_y >= 0:
                if abs(actual_x - (x + .5) * raw_w / w) <= 1.5 and abs(actual_y - (y + .5) * raw_h / h) <= 1.5:
                    return
            now = time.monotonic()
            if now >= next_motion:
                # Plasma can shorten the first absolute motion at an output edge.
                if actual_x < 0 or actual_y < 0:
                    move(w / 2, h / 2)
                move(x + .5, y + .5)
                next_motion = now + .06
            time.sleep(.012)
        raise Refused("observe_again")

    def close(self):
        self.reader.close()
        self.channel.close()
        try:
            self.child.wait(timeout=.4)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()
