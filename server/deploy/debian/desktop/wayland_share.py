# SPDX-License-Identifier: AGPL-3.0-only
"""Share one monitor selected in the local Wayland portal for the lifetime of the base window."""
import base64
import fcntl
import hashlib
import io
import logging
import os
from pathlib import Path
import re
import stat
import threading
import time

import gi
gi.require_version("GdkWayland", "4.0")
gi.require_version("Gst", "1.0")
gi.require_version("GstApp", "1.0")
gi.require_version("GstVideo", "1.0")
gi.require_version("Gdk", "4.0")
from gi.repository import Gdk, Gio, GLib, Gst, GstApp, GstVideo, GdkWayland
from PIL import Image, ImageChops
from wayland_portal import RemotePortal
from wayland_monitor import PortalMonitor
from desktop_session import DesktopSession, Refused, open_server, require


class WaylandDesktop(DesktopSession):
    def __init__(self, portal_session, node, logical, pipeline, stopped, monitor=None):
        super().__init__()
        self.portal_session = portal_session
        self.node = node
        self.logical = logical
        self.pipeline = pipeline
        self.sink = pipeline.get_by_name("frames") if pipeline else None
        self.stopped = stopped
        self.monitor = monitor

    def alive(self):
        require(not self.stopped.is_set(),
                "guest_unavailable")

    def sample(self, timeout=Gst.SECOND):
        self.alive()
        if self.monitor:
            image = self.monitor.read(b"F")
            self.alive()
            return image
        sample = self.sink.try_pull_sample(timeout)
        require(sample is not None, "guest_unavailable")
        buf = sample.get_buffer()
        info = GstVideo.VideoInfo.new_from_caps(sample.get_caps())
        require(info and 0 < info.width <= 1920 and 0 < info.height <= 1080, "observe_again")
        clock = self.pipeline.get_clock()
        require(clock and buf.pts != Gst.CLOCK_TIME_NONE, "observe_again")
        running = sample.get_segment().to_running_time(Gst.Format.TIME, buf.pts)
        require(running != Gst.CLOCK_TIME_NONE and abs(clock.get_time() - self.pipeline.get_base_time() - running) < 2 * Gst.SECOND,
                "observe_again")
        pixels = buf.extract_dup(0, buf.get_size())
        image = Image.frombytes("RGB", (info.width, info.height), pixels[info.offset[0]:], "raw", "RGB", info.stride[0])
        self.alive()
        return image

    def geometry(self):
        state = self.state()
        return state["width"], state["height"]

    def state(self):
        # Caps describe the actual transmitted image even for a HiDPI monitor.
        self.alive()
        if self.monitor:
            require(self.monitor.size, "guest_unavailable")
            width, height = self.monitor.size
        else:
            caps = self.sink.get_static_pad("sink").get_current_caps()
            require(caps is not None, "guest_unavailable")
            info = GstVideo.VideoInfo.new_from_caps(caps)
            width, height = info.width, info.height
        return dict(platform="wayland", canPaste=self.portal_session.clipboard, session=self.session, revision=self.revision, holder=self.holder,
                    width=width, height=height)

    def capture(self):
        image = self.sample()
        return image.size, "", image

    @staticmethod
    def fingerprint(image):
        return hashlib.sha256(image.tobytes()).digest()

    @staticmethod
    def encode(image):
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=80)
        return base64.b64encode(buf.getvalue()).decode("ascii")

    def keystroke(self, keys):
        pressed = []
        try:
            for key in keys:
                self.alive()
                self.portal_session.input("NotifyKeyboardKeysym", "iu", key, 1)
                pressed.append(key)
        finally:
            if not self.stopped.is_set():
                for key in reversed(pressed):
                    self.portal_session.input("NotifyKeyboardKeysym", "iu", key, 0)

    def perform(self, action, geometry, image):
        kind = action.get("kind")
        current = self.sample()
        require(current.size == geometry, "observe_again")
        if kind in ("click", "scroll"):
            x, y = action.get("x"), action.get("y")
            w, h = geometry
            require(type(x) is int and type(y) is int and 0 <= x < w and 0 <= y < h)
            box = max(0, x-24), max(0, y-24), min(w, x+25), min(h, y+25)
            require(current.crop(box).tobytes() == image.crop(box).tobytes(), "observe_again")
            steps = action.get("steps")
            button = action.get("button", "left")
            if kind == "click":
                require(button in ("left", "right"))
            else:
                require(type(steps) is int and 0 < abs(steps) <= 12)
            self.check_deadline()
            self.alive()
            if self.monitor:
                self.monitor.position_pointer(self.portal_session, self.node, (x, y), (w, h), self.logical, self.check_input)
                self.check_input()
            else:
                self.portal_session.input("NotifyPointerMotionAbsolute", "udd", self.node, (x + .5) * self.logical[0] / w, (y + .5) * self.logical[1] / h)
            if kind == "click":
                code = 0x110 if button == "left" else 0x111
                self.portal_session.input("NotifyPointerButton", "iu", code, 1)
                self.portal_session.input("NotifyPointerButton", "iu", code, 0)
            else:
                self.portal_session.input("NotifyPointerAxisDiscrete", "ui", 0, steps)
            return
        require(kind in ("text", "key"))
        # Unlike an isolated guest, the local person can move focus between observation and input.
        self.check_focus(image, current)
        if kind == "key":
            key = action.get("key")
            require(isinstance(key, str) and len(key) <= 60 and re.fullmatch(r"[A-Za-z0-9_]+(?:\+[A-Za-z0-9_]+){0,3}", key))
            aliases = {"ctrl": "Control_L", "alt": "Alt_L", "shift": "Shift_L", "super": "Super_L"}
            keys = [Gdk.keyval_from_name(aliases.get(name.lower(), name)) for name in key.split("+")]
            require(all(k and k != Gdk.KEY_VoidSymbol for k in keys))
            self.check_deadline()
            self.keystroke(keys)
        else:
            text = action.get("text")
            require(isinstance(text, str) and 0 < len(text) <= 4000 and all(c.isprintable() or c in "\n\t" for c in text))
            # Pasting preserves literal text, including newlines and keyboard-layout-independent Unicode.
            # A terminal needs its own paste shortcut.
            terminal = action.get("terminal", False)
            require(type(terminal) is bool)
            keys = [Gdk.KEY_Control_L, Gdk.KEY_Shift_L, Gdk.KEY_v] if terminal else [Gdk.KEY_Control_L, Gdk.KEY_v]
            def check_target():
                self.check_focus(image, self.sample())
                self.check_deadline()
            self.check_deadline()
            self.portal_session.paste(text, lambda: self.keystroke(keys), check_target)

    def check_input(self):
        self.alive()
        self.check_deadline()

    @staticmethod
    def check_focus(observed, current):
        require(observed.size == current.size, "observe_again")
        changed = ImageChops.difference(observed, current).getbbox()
        if changed:
            x0, y0, x1, y1 = changed
            # A blinking insertion caret should not prevent input into a static editor.
            require(x1 - x0 <= 3 and y1 - y0 <= 42, "observe_again")


class WaylandShare:
    def __init__(self, window, changed):
        self.window = window
        self.changed = changed
        self.stopped = threading.Event()
        self.portal = self.pipeline = self.bus = self.fd = self.surface = None
        self.startup_timer = 0
        self.video_worker = False
        self.watchers = []
        self.monitor_signals = []
        self.picker = None
        self.verify_pointer = False
        self.monitor = None

    def start(self):
        Gst.init(None)
        self.portal = RemotePortal(self.stopped, self.stop)
        try:
            self.watch_lock()
        except (GLib.Error, OSError, Refused) as error:
            logging.debug("Wayland lock state prevents sharing: %s", error)
            self.stop("unavailable")
            return
        self.surface = self.window.get_surface()
        if not isinstance(self.surface, GdkWayland.WaylandToplevel) or not self.surface.export_handle(self.exported):
            self.surface = None
            self.stop("unavailable")

    def exported(self, _surface, handle, *_):
        if not self.stopped.is_set():
            threading.Thread(target=self.request, args=("wayland:" + handle,), daemon=True).start()

    def request(self, parent):
        try:
            streams = self.portal.open(parent)
            GLib.idle_add(self.select_monitor, streams)
        except (GLib.Error, Refused, OSError) as error:
            logging.debug("Wayland consent failed: %s", error)
            reason = str(error) if isinstance(error, Refused) else "unavailable"
            GLib.idle_add(self.stop, reason if reason in ("cancelled", "guest_permissions") else "unavailable")

    def select_monitor(self, streams):
        if self.stopped.is_set():
            return GLib.SOURCE_REMOVE
        try:
            self.verify_pointer = len(streams) > 1 and self.portal.separate_monitors
            if len(streams) == 1:
                self.connect_monitor(*streams[0])
            else:
                threading.Thread(target=self.preview_monitors, args=(streams,), daemon=True).start()
        except (GLib.Error, OSError, Refused) as error:
            logging.debug("Wayland monitor selection unavailable: %s", error)
            self.stop("unavailable")
        return GLib.SOURCE_REMOVE

    @staticmethod
    def video_pipeline(node, props, fd):
        pipeline = Gst.parse_launch("pipewiresrc name=source keepalive-time=200 always-copy=true ! videoconvert ! "
                "videoscale ! video/x-raw,format=RGB,width=(int)[1,1920],height=(int)[1,1080],pixel-aspect-ratio=1/1 ! "
                "appsink name=frames drop=true max-buffers=1 sync=false enable-last-sample=false")
        source = pipeline.get_by_name("source")
        source.set_property("fd", fd)
        if "pipewire-serial" in props:
            source.set_property("target-object", str(props["pipewire-serial"]))
        else:
            source.set_property("path", str(node))
        return pipeline

    def preview_monitors(self, streams):
        previews = []
        try:
            for node, props in streams:
                if self.stopped.is_set():
                    return
                fd = self.portal.video_fd()
                pipeline = None
                try:
                    pipeline = self.video_pipeline(node, props, fd)
                    require(pipeline.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE, "guest_unavailable")
                    # Local previews identify screens even when the portal omits their names and positions.
                    reader = WaylandDesktop(self.portal, node, None, pipeline, self.stopped)
                    image = reader.sample(3 * Gst.SECOND)
                    image.thumbnail((180, 100))
                    previews.append((node, props, image))
                finally:
                    if pipeline:
                        pipeline.set_state(Gst.State.NULL)
                    os.close(fd)
            GLib.idle_add(self.show_picker, previews)
        except (GLib.Error, OSError, Refused, TypeError, ValueError) as error:
            logging.debug("Wayland monitor preview failed: %s", error)
            GLib.idle_add(self.stop, "unavailable")

    def show_picker(self, previews):
        if not self.stopped.is_set():
            self.picker = self.window.choose_monitor(previews, self.connect_monitor, self.stop)
        return GLib.SOURCE_REMOVE

    def connect_monitor(self, node, props):
        self.picker = None
        if self.stopped.is_set():
            return
        def connect():
            try:
                GLib.idle_add(self.start_video, node, props, self.portal.video_fd())
            except (GLib.Error, OSError, Refused) as error:
                logging.debug("Wayland stream connection failed: %s", error)
                GLib.idle_add(self.stop, "unavailable")
        threading.Thread(target=connect, daemon=True).start()

    def start_video(self, node, props, fd):
        if self.stopped.is_set():
            os.close(fd)
            return GLib.SOURCE_REMOVE
        self.fd = fd
        try:
            logical = props.get("logical_size") or props.get("size")
            require(logical and len(logical) == 2 and all(type(v) is int and v > 0 for v in logical))
            if self.verify_pointer:
                self.monitor = PortalMonitor(fd, node)
            else:
                self.pipeline = self.video_pipeline(node, props, fd)
                self.bus = self.pipeline.get_bus()
                self.bus.add_signal_watch()
                self.bus.connect("message::error", self.video_error)
                self.bus.connect("message::eos", lambda *_: self.stop())
            desktop = WaylandDesktop(self.portal, node, logical, self.pipeline, self.stopped, self.monitor)
            self.startup_timer = GLib.timeout_add_seconds(8, self.video_timeout)
            self.video_worker = True
            threading.Thread(target=self.listen, args=(desktop,), daemon=True).start()
        except (GLib.Error, Refused, OSError, ValueError, TypeError) as error:
            logging.debug("Wayland session did not start: %s", error)
            self.stop("unavailable")
        return GLib.SOURCE_REMOVE

    def video_timeout(self):
        self.startup_timer = 0
        return self.stop("unavailable")

    def video_error(self, _bus, message):
        if message:
            error, detail = message.parse_error()
            logging.debug("Wayland video diagnostic: %s", detail)
            logging.warning("Wayland video failed: %s", error.message)
        self.stop("unavailable")

    def watch_lock(self):
        def lock_changed(_bus, _sender, _path, _interface, _signal, params):
            if params.unpack()[0]:
                self.stop()
        monitors = self.window.get_display().get_monitors()
        self.monitor_signals.append((monitors, monitors.connect("items-changed", lambda *_: self.stop())))
        for index in range(monitors.get_n_items()):
            monitor = monitors.get_item(index)
            for prop in ("geometry", "scale-factor", "scale"):
                if monitor.find_property(prop):
                    self.monitor_signals.append((monitor, monitor.connect("notify::" + prop, lambda *_: self.stop())))
        user = self.portal.bus
        for name, path in (("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver"),
                           ("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver")):
            sub = user.signal_subscribe(name, name, "ActiveChanged", None, None, Gio.DBusSignalFlags.NONE, lock_changed)
            self.watchers.append((user, sub))
            try:
                active, = user.call_sync(name, path, name, "GetActive", None, None,
                                         Gio.DBusCallFlags.NO_AUTO_START, 1000, None).unpack()
            except GLib.Error as error:
                if Gio.DBusError.get_remote_error(error) not in (
                        "org.freedesktop.DBus.Error.ServiceUnknown", "org.freedesktop.DBus.Error.NameHasNoOwner",
                        "org.freedesktop.DBus.Error.UnknownInterface", "org.freedesktop.DBus.Error.UnknownObject",
                        "org.freedesktop.DBus.Error.UnknownMethod"):
                    raise
            else:
                require(not active, "guest_unavailable")
        system = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        sub = system.signal_subscribe("org.freedesktop.login1", "org.freedesktop.login1.Manager", "PrepareForSleep",
                "/org/freedesktop/login1", None, Gio.DBusSignalFlags.NONE, lock_changed)
        self.watchers.append((system, sub))
        login = "org.freedesktop.login1"
        session_id = os.environ.get("XDG_SESSION_ID") or "auto"
        try:
            path, = system.call_sync(login, "/org/freedesktop/login1", login + ".Manager", "GetSession",
                    GLib.Variant("(s)", (session_id,)), None, Gio.DBusCallFlags.NONE, 1000, None).unpack()
        except GLib.Error as error:
            if Gio.DBusError.get_remote_error(error) not in (
                    "org.freedesktop.login1.NoSuchSession", "org.freedesktop.login1.NoSessionForPID"):
                raise
            return
        sub = system.signal_subscribe(login, login + ".Session", "Lock", path, None,
                                      Gio.DBusSignalFlags.NONE, lambda *_: self.stop())
        self.watchers.append((system, sub))
        def locked_hint(_bus, _sender, _path, _interface, _signal, params):
            if params.unpack()[1].get("LockedHint"):
                self.stop()
        sub = system.signal_subscribe(login, "org.freedesktop.DBus.Properties", "PropertiesChanged", path,
                                      login + ".Session", Gio.DBusSignalFlags.NONE, locked_hint)
        self.watchers.append((system, sub))
        locked, = system.call_sync(login, path, "org.freedesktop.DBus.Properties", "Get",
                GLib.Variant("(ss)", (login + ".Session", "LockedHint")), None,
                Gio.DBusCallFlags.NONE, 1000, None).unpack()
        require(not locked, "guest_unavailable")

    def listen(self, desktop):
        try:
            # PipeWire negotiation may block when the desktop session manager is unavailable.
            # All pipeline state changes run here so local stop and window close remain responsive.
            require(not self.stopped.is_set(), "guest_unavailable")
            if self.pipeline:
                require(self.pipeline.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE, "guest_unavailable")
            # Publish the socket only after the portal supplied an actual, fresh video frame.
            until = time.monotonic() + 5
            while True:
                try:
                    desktop.sample()
                    break
                except Refused as error:
                    if self.stopped.is_set() or time.monotonic() >= until:
                        raise
                    if str(error) not in ("observe_again", "guest_unavailable"):
                        raise
                    self.stopped.wait(.04)
            runtime = Path(os.environ["XDG_RUNTIME_DIR"])
            folder = runtime / "faro-base"
            path = folder / "wayland.sock"
            require(runtime.is_absolute())
            folder.mkdir(mode=0o700, exist_ok=True)
            guard = os.open(folder, os.O_NOFOLLOW | os.O_DIRECTORY)
            try:
                meta = os.fstat(guard)
                require(meta.st_uid == os.getuid() and stat.S_IMODE(meta.st_mode) == 0o700)
                fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with open_server(str(path), desktop, GLib.Error) as server:
                    try:
                        path.chmod(0o600)
                        server.timeout = .2
                        GLib.idle_add(self.ready)
                        while not self.stopped.is_set():
                            require(not self.monitor or self.monitor.child.poll() is None, "guest_unavailable")
                            server.handle_request()
                    finally:
                        path.unlink(missing_ok=True)
            finally:
                os.close(guard)
        except (OSError, Refused, KeyError) as error:
            logging.warning("Wayland capture unavailable (%s)", error)
            GLib.idle_add(self.stop, "unavailable")
        finally:
            if self.pipeline:
                self.pipeline.set_state(Gst.State.NULL)
            if self.monitor:
                self.monitor.close()
            os.close(self.fd)

    def ready(self):
        if not self.stopped.is_set():
            if self.startup_timer:
                GLib.source_remove(self.startup_timer)
                self.startup_timer = 0
            self.changed(self, "active")
        return GLib.SOURCE_REMOVE

    def stop(self, reason="stopped"):
        if not self.stopped.is_set():
            self.stopped.set()
            if self.picker:
                self.picker.destroy()
                self.picker = None
            if self.portal:
                self.portal.close()
            if self.surface:
                self.surface.unexport_handle()
            for obj, signal in self.monitor_signals:
                obj.disconnect(signal)
            for bus, sub in self.watchers:
                bus.signal_unsubscribe(sub)
            if self.bus:
                self.bus.remove_signal_watch()
            if self.startup_timer:
                GLib.source_remove(self.startup_timer)
                self.startup_timer = 0
            if not self.video_worker and self.fd is not None and self.fd >= 0:
                os.close(self.fd)
            self.changed(self, reason)
        return GLib.SOURCE_REMOVE
