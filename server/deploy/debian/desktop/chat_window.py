# SPDX-License-Identifier: AGPL-3.0-only
"""The installed React interface, served from read-only assets in a GTK window."""
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import secrets
import socket
import stat
import subprocess
from urllib.parse import unquote, urlsplit

import gi
gi.require_version("WebKit", "6.0")
from gi.repository import Gdk, Gio, GLib, Gtk, WebKit

SHARE = Path("/usr/share/faro-base")
ORIGIN = "faro-app://localhost"


def profile_directory(root, base):
    folder = Path(root) / "faro/desktop" / hashlib.sha256(base.encode()).hexdigest()
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError("Faro desktop profile")
    return str(folder)


def asset(request, _data=None):
    try:
        uri = urlsplit(request.get_uri())
        if uri.netloc != "localhost" or request.get_http_method() not in (None, "GET"):
            raise ValueError()
        root = SHARE / "ui"
        name = unquote(uri.path).lstrip("/") or "index.html"
        path = (root / name).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError()
        stream = Gio.File.new_for_path(str(path)).read(None)
        request.finish(stream, path.stat().st_size, mimetypes.guess_type(path)[0] or "application/octet-stream")
    except (ValueError, OSError, GLib.Error):
        request.finish_error(GLib.Error.new_literal(Gio.io_error_quark(), "Unknown Faro resource", Gio.IOErrorEnum.NOT_FOUND))


class ChatWindow(Gtk.ApplicationWindow):
    def __init__(self, parent, owner_socket, base, label):
        super().__init__(application=parent.get_application(), title="Faro", default_width=1060, default_height=760)
        self.label = label
        self.base = base
        self.owner_socket = str(owner_socket)
        self.key = secrets.token_hex(32)
        self.closed = self.reload_needed = False
        self.listener = self.transport = None
        session = WebKit.NetworkSession.new(profile_directory(GLib.get_user_data_dir(), base),
                                            profile_directory(GLib.get_user_cache_dir(), base))
        context = WebKit.WebContext.new()
        context.register_uri_scheme("faro-app", asset)
        security = context.get_security_manager()
        security.register_uri_scheme_as_secure("faro-app")
        security.register_uri_scheme_as_cors_enabled("faro-app")
        manager = WebKit.UserContentManager()
        self.web = WebKit.WebView(web_context=context, network_session=session, user_content_manager=manager)
        self.web.connect("decide-policy", self.navigate)
        self.retry = Gtk.Button(label=label("Open Faro again", "Volver a abrir Faro"), halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER)
        self.retry.connect("clicked", self.reopen)
        self.web.connect("web-process-terminated", self.renderer_stopped)
        self.connect("close-request", self.closing)
        try:
            self.listener = socket.socket()
            self.listener.bind(("127.0.0.1", 0))
            self.listener.listen(64)
            port = self.listener.getsockname()[1]
            self.start_transport()
            descriptor = json.dumps({"baseUrl": f"http://127.0.0.1:{port}", "token": self.key, "claudeLogin": True})
            js = ("if (location.protocol === 'faro-app:' && location.host === 'localhost') "
                  "Object.defineProperty(window, 'faroLinux', {value: Object.freeze(" + descriptor + ")});")
            manager.add_script(WebKit.UserScript.new(js, WebKit.UserContentInjectedFrames.TOP_FRAME,
                                                     WebKit.UserScriptInjectionTime.START, None, None))
            self.set_child(self.web)
            self.web.load_uri(ORIGIN + "/")
        except Exception:
            self.closing()
            self.destroy()
            raise

    def start_transport(self):
        child = subprocess.Popen(["/opt/faro/bin/node", str(SHARE / "window-transport.mjs"),
                                  str(self.listener.fileno()), self.owner_socket, self.base],
                                 pass_fds=(self.listener.fileno(),), stdin=subprocess.PIPE)
        self.transport = child
        def stopped(_, status):
            child.returncode = os.waitstatus_to_exitcode(status)
            child.stdin.close()
            self.transport = None
            if not self.closed:
                self.set_child(self.retry)
        GLib.child_watch_add(GLib.PRIORITY_DEFAULT, child.pid, stopped)
        child.stdin.write((self.key + "\n").encode("ascii"))
        child.stdin.flush()

    def renderer_stopped(self, *_):
        self.reload_needed = True
        self.set_child(self.retry)

    def reopen(self, _):
        if not self.transport:
            try:
                self.start_transport()
            except OSError:
                return
        self.set_child(self.web)
        if self.reload_needed:
            self.reload_needed = False
            self.web.reload()

    def navigate(self, view, decision, kind):
        if kind not in (WebKit.PolicyDecisionType.NAVIGATION_ACTION, WebKit.PolicyDecisionType.NEW_WINDOW_ACTION):
            return False
        action = decision.get_navigation_action()
        uri = action.get_request().get_uri()
        try:
            target = urlsplit(uri)
        except ValueError:
            decision.ignore()
            return True
        if uri == "faro-action:claude-login":
            decision.ignore()
            if action.is_user_gesture() and self.web.get_uri().split("#", 1)[0] == ORIGIN + "/":
                try:
                    launcher = Gio.AppInfo.create_from_commandline("/usr/bin/faro-server claude login", "Claude Code",
                                                                  Gio.AppInfoCreateFlags.NEEDS_TERMINAL)
                    launcher.launch([], self.get_display().get_app_launch_context())
                except GLib.Error:
                    dialog = Gtk.MessageDialog(transient_for=self, modal=True, buttons=Gtk.ButtonsType.CLOSE,
                                               text=self.label("Run faro-server claude login in a terminal on this base.",
                                                               "Ejecuta faro-server claude login en una terminal de esta base."))
                    dialog.connect("response", lambda dialog, *_: dialog.destroy())
                    dialog.present()
            return True
        if kind == WebKit.PolicyDecisionType.NAVIGATION_ACTION and target.scheme == "faro-app" and target.netloc == "localhost":
            return False
        decision.ignore()
        if action.is_user_gesture() and target.scheme in ("https", "http") and target.hostname:
            Gtk.show_uri(self, uri, Gdk.CURRENT_TIME)
        return True

    def closing(self, *_):
        self.closed = True
        if self.transport:
            self.transport.stdin.close()
        if self.listener:
            self.listener.close()
            self.listener = None
        return False
