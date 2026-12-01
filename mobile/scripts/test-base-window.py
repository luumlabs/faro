"""Drive the installed GTK controls on a disposable Linux display. Pairing output is private."""
import io
import os
import re
import runpy
import subprocess
import sys
import time

from PIL import ImageGrab

faro = runpy.run_path("/usr/bin/faro-base", run_name="faro_base")
Gtk, Gio, GLib = (faro[key] for key in ("Gtk", "Gio", "GLib"))


def wait_for(check, description):
    deadline = time.monotonic() + 12
    context = GLib.MainContext.default()
    while time.monotonic() < deadline:
        while context.iteration(False):
            pass
        result = check()
        if result:
            return result
        time.sleep(0.05)
    raise RuntimeError(description)


def decoded_qr():
    image = ImageGrab.grab(xdisplay=os.environ["DISPLAY"])
    data = io.BytesIO()
    image.save(data, format="PNG")
    scan = subprocess.run(["zbarimg", "--raw", "--quiet", "-"], input=data.getvalue(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    code = scan.stdout.decode().strip()
    return code if scan.returncode == 0 and re.fullmatch(r"faro://pair\?d=[A-Za-z0-9_-]+", code) else None


def main():
    action, *arguments = sys.argv[1:]
    app = Gtk.Application(application_id="com.luumlabs.Faro.Base.Test", flags=Gio.ApplicationFlags.NON_UNIQUE)
    app.register(None)
    window = faro["BaseWindow"](app)
    window.present()
    try:
        wait_for(lambda: window.state and not window.polling, "The base status did not load.")
        assert Gtk.IconTheme.get_for_display(window.get_display()).has_icon("com.luumlabs.Faro.Base")
        if action == "offline":
            assert window.state == "off" and window.action.get_visible()
            assert window.action.get_label() == faro["label"]("Start Faro at sign-in", "Iniciar Faro al abrir sesión")
            return
        if action == "login":
            assert window.state == "needs_login" and window.action.get_visible()
            assert faro["sign_in_url"](window.url)
            assert window.action.get_label() == faro["label"]("Connect to Tailscale", "Conectar con Tailscale")
            return
        if action == "start":
            assert window.state == "off"
            window.action.emit("clicked")
            wait_for(lambda: window.state == "needs_login", "The installed user service did not start.")
            return
        assert window.state == "running"
        if action == "pair":
            window.action.emit("clicked")
            wait_for(lambda: window.pair_window, "The pairing window did not open.")
            code = wait_for(decoded_qr, "The QR on screen could not be read.")
            copy = window.pair_window.get_child().get_last_child()
            copy.emit("clicked")
            values = []
            window.get_clipboard().read_text_async(None, lambda clip, result: values.append(clip.read_text_finish(result)))
            wait_for(lambda: values, "The copy button did not put the code on the clipboard.")
            assert values == [code]
            window.expires = time.time() - 1
            wait_for(lambda: not window.pair_window, "The expired QR stayed on screen.")
            assert not window.code and window.get_clipboard().get_content() is None
            print(code)
        elif action == "revoke":
            assert len(arguments) == 1
            index = next(i for i, (device, _) in enumerate(window.devices) if device == arguments[0])
            row = window.rows.get_first_child()
            for _ in range(index):
                row = row.get_next_sibling()
            for response in (Gtk.ResponseType.CANCEL, Gtk.ResponseType.ACCEPT):
                row.get_last_child().emit("clicked")
                dialog = next(w for w in Gtk.Window.list_toplevels() if isinstance(w, Gtk.MessageDialog))
                dialog.response(response)
                if response == Gtk.ResponseType.CANCEL:
                    assert arguments[0] in dict(faro["current_state"]()[3])
            wait_for(lambda: arguments[0] not in dict(window.devices), "The revoked device stayed in the list.")
        else:
            raise ValueError("Choose pair, revoke, offline, start or login.")
    finally:
        window.close()


if __name__ == "__main__":
    main()
