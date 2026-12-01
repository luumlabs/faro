# SPDX-License-Identifier: AGPL-3.0-only
"""One non-persistent XDG RemoteDesktop grant, including write-only text transfer."""
import os
import threading
import time
import uuid

from gi.repository import Gio, GLib
from desktop_session import Refused, require

BUS = "org.freedesktop.portal.Desktop"
ROOT = "/org/freedesktop/portal/desktop"
PREFIX = "org.freedesktop.portal."
TEXT = ("text/plain;charset=utf-8", "text/plain")
FLAGS = Gio.DBusCallFlags.NONE


class RemotePortal:
    def __init__(self, stopped, on_close):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.sender = self.bus.get_unique_name()[1:].replace(".", "_")
        self.stopped = stopped
        self.on_close = on_close
        self.cancel = Gio.Cancellable()
        self.subscriptions = []
        self.lock = threading.Lock()
        self.session = self.request = None
        self.clipboard = False
        self.separate_monitors = "KDE" in os.environ.get("XDG_CURRENT_DESKTOP", "").upper().split(":")
        self.pending_text = None

    def call(self, interface, method, signature, args, fd=False):
        require(not self.stopped.is_set(), "guest_unavailable")
        params = GLib.Variant(signature, args)
        if fd:
            result, fds = self.bus.call_with_unix_fd_list_sync(BUS, ROOT, PREFIX + interface, method,
                    params, None, FLAGS, 2000, None, self.cancel)
            return fds.get(result.unpack()[0])
        return self.bus.call_sync(BUS, ROOT, PREFIX + interface, method, params, None, FLAGS, 2000, self.cancel).unpack()

    def close_path(self, path, kind):
        if path:
            self.bus.call(BUS, path, PREFIX + kind, "Close", None, None, FLAGS, 2000, None, None)

    def request_result(self, interface, method, signature, args, options):
        token = "faro" + uuid.uuid4().hex
        path = ROOT + "/request/" + self.sender + "/" + token
        options = {**options, "handle_token": GLib.Variant("s", token)}
        event = threading.Event()
        result = []
        def response(_bus, _sender, _path, _interface, _signal, params):
            result.extend(params.unpack())
            event.set()
        sub = self.bus.signal_subscribe(BUS, PREFIX + "Request", "Response", path, None,
                                        Gio.DBusSignalFlags.NONE, response)
        try:
            with self.lock:
                require(not self.stopped.is_set(), "guest_unavailable")
                self.request = path
            returned, = self.call(interface, method, signature, (*args, options))
            require(returned == path, "guest_unavailable")
            while not event.wait(.2):
                require(not self.stopped.is_set(), "guest_unavailable")
            code, results = result
            require(code == 0, "cancelled" if code == 1 else "guest_unavailable")
            return results
        finally:
            self.bus.signal_unsubscribe(sub)
            with self.lock:
                self.request = None

    def subscribe(self, interface, signal, callback, path=ROOT):
        with self.lock:
            require(not self.stopped.is_set(), "guest_unavailable")
            self.subscriptions.append(self.bus.signal_subscribe(BUS, PREFIX + interface, signal, path, None,
                                      Gio.DBusSignalFlags.NONE, callback))

    def open(self, parent):
        token = "faro" + uuid.uuid4().hex
        session = ROOT + "/session/" + self.sender + "/" + token
        with self.lock:
            self.session = session
        self.subscribe("Session", "Closed", lambda *_: self.on_close(), session)
        reply = self.request_result("RemoteDesktop", "CreateSession", "(a{sv})", (),
                                    {"session_handle_token": GLib.Variant("s", token)})
        require(reply.get("session_handle") == session, "guest_unavailable")
        self.request_result("RemoteDesktop", "SelectDevices", "(oa{sv})", (session,), {"types": GLib.Variant("u", 3)})
        sources = {"types": GLib.Variant("u", 1)}
        # Plasma's RemoteDesktop portal otherwise returns one stream of the entire workspace.
        if self.separate_monitors:
            sources["multiple"] = GLib.Variant("b", True)
        self.request_result("ScreenCast", "SelectSources", "(oa{sv})", (session,), sources)
        try:
            self.call("Clipboard", "RequestClipboard", "(oa{sv})", (session, {}))
        except GLib.Error as error:
            if Gio.DBusError.get_remote_error(error) not in (
                    "org.freedesktop.DBus.Error.UnknownMethod", "org.freedesktop.DBus.Error.UnknownInterface",
                    "org.freedesktop.portal.Error.NotSupported", "org.freedesktop.portal.Error.NotAllowed"):
                raise
        self.subscribe("Clipboard", "SelectionTransfer", self.transfer)
        self.subscribe("Clipboard", "SelectionOwnerChanged", self.owner_changed)
        result = self.request_result("RemoteDesktop", "Start", "(osa{sv})", (session, parent), {})
        require(result.get("devices", 0) & 3 == 3, "guest_permissions")
        streams = result.get("streams", ())
        require(streams and all(props.get("source_type", 1) == 1 for _, props in streams), "guest_unavailable")
        self.clipboard = result.get("clipboard_enabled") is True
        return streams

    def video_fd(self):
        return self.call("ScreenCast", "OpenPipeWireRemote", "(oa{sv})", (self.session, {}), fd=True)

    def input(self, method, signature, *args):
        self.call("RemoteDesktop", method, "(oa{sv}" + signature + ")", (self.session, {}, *args))

    def paste(self, text, shortcut, check_target):
        require(self.clipboard, "clipboard_unavailable")
        offered, owned, transferred = text.encode("utf-8"), threading.Event(), threading.Event()
        offer = (offered, owned, transferred)
        with self.lock:
            self.pending_text = offer
        self.call("Clipboard", "SetSelection", "(oa{sv})",
                  (self.session, {"mime_types": GLib.Variant("as", TEXT)}))
        require(owned.wait(1) and not self.stopped.is_set(), "clipboard_unavailable")
        check_target()
        with self.lock:
            require(self.pending_text is offer, "observe_again")
        shortcut()
        # A clipboard manager and the destination may request the same bytes independently.
        # Keep serving the selection until the next owner takes it or the portal closes.
        limit = time.monotonic() + 2
        while not transferred.wait(.1):
            require(not self.stopped.is_set() and time.monotonic() < limit, "outcome_unknown")

    def owner_changed(self, _bus, _sender, _path, _interface, _signal, params):
        session, options = params.unpack()
        if session != self.session:
            return
        with self.lock:
            if self.pending_text:
                if options.get("session_is_owner"):
                    self.pending_text[1].set()
                elif self.pending_text[1].is_set():
                    self.pending_text = None

    def transfer(self, _bus, _sender, _path, _interface, _signal, params):
        session, mime, serial = params.unpack()
        if session != self.session or self.stopped.is_set():
            return
        with self.lock:
            offer = self.pending_text if mime in TEXT else None
        # Multiple MIME requests can belong to a single paste. The agent never reads a local selection.
        threading.Thread(target=self.write_offer, args=(session, serial, offer), daemon=True).start()

    def write_offer(self, session, serial, offer):
        success = False
        try:
            if offer:
                fd = self.call("Clipboard", "SelectionWrite", "(ou)", (session, serial), fd=True)
                try:
                    os.set_blocking(fd, False)
                    data = memoryview(offer[0])
                    limit = time.monotonic() + 1
                    while data:
                        with self.lock:
                            if self.stopped.is_set() or self.pending_text is not offer or time.monotonic() > limit:
                                break
                        try:
                            data = data[os.write(fd, data):]
                        except BlockingIOError:
                            self.stopped.wait(.01)
                    success = not data
                finally:
                    os.close(fd)
        except (GLib.Error, OSError, Refused):
            success = False
        try:
            self.call("Clipboard", "SelectionWriteDone", "(oub)", (session, serial, success))
            if success:
                offer[2].set()
        except (GLib.Error, Refused):
            pass

    def close(self):
        self.cancel.cancel()
        with self.lock:
            self.pending_text = None
            for sub in self.subscriptions:
                self.bus.signal_unsubscribe(sub)
            self.subscriptions.clear()
            request, session = self.request, self.session
        self.close_path(request, "Request")
        self.close_path(session, "Session")
