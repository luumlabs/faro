"""Private control of the container's own X11 session."""
import base64
import hashlib
import io
import os
import re
import subprocess
import sys

from PIL import ImageGrab
from Xlib import Xatom, display, error
from desktop_session import DesktopSession, Refused, health, require, serve

SOCKET = "/run/faro-desktop/control.sock"
APPS = {"editor": ["mousepad"], "files": ["pcmanfm", os.path.expanduser("~/Documents")], "terminal": ["xterm"]}
SIZES = {"1024x768", "1280x720", "1280x800", "1920x1080"}


def run(*args, data=None):
    subprocess.run(args, input=data, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=4)


class Desktop(DesktopSession):
    def __init__(self):
        super().__init__()
        self.x = display.Display()
        self.root = self.x.screen().root
        self.active = self.x.intern_atom("_NET_ACTIVE_WINDOW")

    def geometry(self):
        area = self.root.get_geometry()
        require(0 < area.width <= 4096 and 0 < area.height <= 4096 and area.width * area.height <= 8294400, "observe_again")
        prop = self.root.get_full_property(self.active, Xatom.WINDOW)
        window = int(prop.value[0]) if prop is not None and len(prop.value) else 0
        bounds = None
        if window:
            try:
                active = self.x.create_resource_object("window", window)
                rect = active.get_geometry()
                pos = self.root.translate_coords(active, 0, 0)
                bounds = (pos.x, pos.y, rect.width, rect.height)
            except error.XError:
                raise Refused("observe_again")
        return area.width, area.height, window, bounds

    def state(self):
        area = self.root.get_geometry()
        return dict(session=self.session, revision=self.revision, holder=self.holder,
                    width=area.width, height=area.height)

    def capture(self):
        geometry = self.geometry()
        title = ""
        if geometry[2]:
            window = self.x.create_resource_object("window", geometry[2])
            prop = window.get_full_property(self.x.intern_atom("_NET_WM_NAME"), self.x.intern_atom("UTF8_STRING"))
            if prop is not None:
                title = bytes(prop.value[:1024]).decode("utf-8", errors="replace")[:200]
        image = ImageGrab.grab(xdisplay=os.environ["DISPLAY"]).convert("RGB")
        require(image.size == geometry[:2] and self.geometry() == geometry, "observe_again")
        return geometry, title, image

    @staticmethod
    def fingerprint(image):
        return hashlib.sha256(image.tobytes()).digest()

    @staticmethod
    def encode(image):
        encoded = io.BytesIO()
        image.save(encoded, format="JPEG", quality=80)
        return base64.b64encode(encoded.getvalue()).decode("ascii")

    def perform(self, action, geometry, image):
        kind = action.get("kind")
        if kind == "open":
            app = action.get("app")
            require(isinstance(app, str) and app in APPS)
            subprocess.Popen(APPS[app], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif kind == "text":
            text = action.get("text")
            require(isinstance(text, str) and 0 < len(text) <= 4000 and "\0" not in text)
            run("xclip", "-selection", "clipboard", "-in", data=text.encode("utf-8"))
            run("xdotool", "key", "--clearmodifiers", "ctrl+v")
        elif kind == "key":
            key = action.get("key")
            require(isinstance(key, str) and len(key) <= 60 and re.fullmatch(r"[A-Za-z0-9_]+(?:\+[A-Za-z0-9_]+){0,3}", key))
            run("xdotool", "key", "--clearmodifiers", key)
        elif kind in ("click", "scroll"):
            x, y = action.get("x"), action.get("y")
            require(type(x) is int and type(y) is int and 0 <= x < geometry[0] and 0 <= y < geometry[1])
            area = (max(0, x-24), max(0, y-24), min(geometry[0], x+25), min(geometry[1], y+25))
            now = ImageGrab.grab(bbox=area, xdisplay=os.environ["DISPLAY"]).convert("RGB")
            require(now.tobytes() == image.crop(area).tobytes(), "observe_again")
            if kind == "click":
                button = action.get("button", "left")
                require(button in ("left", "right"))
                run("xdotool", "mousemove", str(x), str(y), "click", "1" if button == "left" else "3")
            else:
                steps = action.get("steps")
                require(type(steps) is int and 0 < abs(steps) <= 12)
                run("xdotool", "mousemove", str(x), str(y), "click", "--repeat", str(abs(steps)), "5" if steps > 0 else "4")
        elif kind == "resize":
            size = action.get("size")
            require(isinstance(size, str) and size in SIZES)
            run("xrandr", "-s", size)
            require(self.geometry()[:2] == tuple(map(int, size.split("x"))), "observe_again")
        else:
            raise Refused("invalid_request")


if __name__ == "__main__":
    if sys.argv[1:] == ["health"]:
        sys.exit(0 if health(SOCKET) else 1)
    serve(SOCKET, Desktop(), error.XError)
