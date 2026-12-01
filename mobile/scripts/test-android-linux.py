#!/usr/bin/env python3
"""Verify pairing, device approvals, resume, a single send and revocation on a disposable Android emulator."""
import argparse
import contextlib
import datetime
import json
import os
from pathlib import Path
import re
import shlex
import struct
import subprocess
import tempfile
import time
import uuid
import urllib.request
import xml.etree.ElementTree as ET

from linux_mobile_lab import ROOT, check_shared_fixture, mobile_controls, output, report_resume, restart_base, start_base, valid_base_target, wait_for


def focused_window(adb):
    dump = output(*adb, "shell", "dumpsys", "window")
    return next((line for line in dump.splitlines() if "mCurrentFocus=" in line), "")


def verify_notice_actions(adb, bundle):
    notifications = output(*adb, "shell", "dumpsys", "notification", "--noredact")
    intents = output(*adb, "shell", "dumpsys", "activity", "intents")
    expected = {45101: ["Seat 1", "Seat 2"], 45102: ["Route 1", "Route 2"], 45103: []}
    records = re.split(r"(?m)^    NotificationRecord\(", notifications)
    for notice, labels in expected.items():
        record = next((r for r in records if f"pkg={bundle} " in r.partition("\n")[0] and
                       f" id={notice} " in r.partition("\n")[0]), None)
        if record is None:
            raise RuntimeError(f"Missing Android notification {notice}.")
        actions = re.findall(r'(?m)^\s*\[\d+\] "([^"]+)" -> PendingIntent\{[^}]*?PendingIntentRecord\{([0-9a-f]+) ', record)
        if [label for label, _ in actions] != labels:
            raise RuntimeError(f"Android notification {notice} has the wrong actions.")
        if any(f"PendingIntentRecord{{{identity} {bundle} " not in intents for _, identity in actions):
            raise RuntimeError(f"Android invalidated a visible action on notification {notice}.")


def verify_scheduled_reminders(remote, guest, node, adb, component, web):
    # Only the disposable base supplied by start_base is seeded. The app reads its real schedule over the tunnel.
    task_id = "task_schedule_qa_" + uuid.uuid4().hex
    title = "Faro reminder QA " + uuid.uuid4().hex[:8]
    start = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0) + datetime.timedelta(hours=1)
    statement = """
const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
db.exec('PRAGMA busy_timeout=5000');
const [id, title, at, operation] = process.argv.slice(2);
if (operation === 'remove') {
  db.prepare('DELETE FROM tasks WHERE id=?').run(id);
} else {
  db.prepare(`INSERT INTO tasks(id,agent_id,title,instructions,schedule,next_run_at,created_at,updated_at,reminder)
    VALUES (?,(SELECT id FROM agents LIMIT 1),?,'QA',?,?,?, ?,1)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, schedule=excluded.schedule, next_run_at=excluded.next_run_at`)
    .run(id,title,JSON.stringify({type:'once',at}),at,at,at);
}
db.close();
"""
    def apply(operation, label, run):
        at = run.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        cmd = shlex.join([node, '-e', statement, guest + '/data/faro/faro.db', task_id, label, at, operation])
        output(*remote, cmd)
        output(*adb, "shell", "input", "keyevent", "KEYCODE_HOME")
        wait_for(lambda: "com.faro.mobile.debug" not in focused_window(adb), 8, "Android left the chat")
        output(*adb, "shell", "am", "start", "-W", "-n", component)
        fire = (run + datetime.timedelta(minutes=1)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        web("scheduled-reminder", titlePrefix=title, label=label, at=fire, removed=operation == "remove")

    apply("add", title, start)
    apply("edit", title + " edited", start)
    apply("move", title + " moved", start + datetime.timedelta(hours=1))
    apply("remove", "", start)
    print("Android replaced the edited and moved reminders and removed the cancelled alarm.", flush=True)


def connect_webview(adb, bundle, stack, log):
    def ready_pid():
        pid = output(*adb, "shell", "pidof", bundle)
        return pid if pid.isdigit() and "webview_devtools_remote_" + pid in output(*adb, "shell", "cat", "/proc/net/unix") else ""
    # pidof may briefly fail while the package is being relaunched.
    def started():
        try:
            return bool(ready_pid())
        except subprocess.CalledProcessError:
            return False
    wait_for(started, 30, "The Android debug WebView did not start")
    pid = ready_pid()
    if not pid:
        raise RuntimeError("The Android process exited before attaching to its WebView.")
    port = output(*adb, "forward", "tcp:0", "localabstract:webview_devtools_remote_" + pid)
    if not port.isdigit():
        raise RuntimeError("Missing Android WebView debug forward.")
    stack.callback(subprocess.run, [*adb, "forward", "--remove", "tcp:" + port], stdout=log, stderr=log)
    def page():
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as result:
                return any(p.get("url", "").startswith("https://faro-mobile.invalid/") for p in json.load(result))
        except (OSError, ValueError):
            return False
    wait_for(page, 30, "The app did not load its private Android WebView origin")
    return port


def operate_system_prompt(adb, action, pin):
    """Send the disposable PIN only after Android's own credential screen has focus."""
    def system_nodes():
        raw = output(*adb, "exec-out", "uiautomator", "dump", "/dev/tty")
        tree = ET.fromstring(raw[raw.index("<?xml"):raw.index("</hierarchy>") + len("</hierarchy>")])
        return [n for n in tree.iter("node") if n.get("package") in ("com.android.systemui", "com.android.settings")]

    def has_pin(nodes):
        return any(n.get("class") == "android.widget.EditText" and n.get("password") == "true" for n in nodes)

    authority = re.compile(r"BiometricPrompt|BiometricDialog|AuthContainerView|ConfirmDeviceCredential|ConfirmLock", re.I)
    wait_for(lambda: authority.search(focused_window(adb)), 18, "Android system approval prompt")
    if action == "cancel":
        for _ in range(2):
            if not authority.search(focused_window(adb)):
                break
            output(*adb, "shell", "input", "keyevent", "KEYCODE_BACK")
            time.sleep(0.3)
        return
    nodes = system_nodes()
    if not has_pin(nodes):
        option = next((n for n in nodes if "PIN" in n.get("text", "").upper() or
                       n.get("resource-id", "").endswith("/button_use_credential")), None)
        if option is None:
            raise RuntimeError("The disposable emulator did not offer system PIN confirmation.")
        left, top, right, bottom = map(int, re.findall(r"\d+", option.get("bounds", "")))
        output(*adb, "shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
        wait_for(lambda: has_pin(system_nodes()), 12, "Android credential confirmation screen")
    if not authority.search(focused_window(adb)):
        raise RuntimeError("The credential prompt lost focus.")
    events = ["KEYCODE_" + digit for digit in pin]
    if subprocess.run([*adb, "shell", "input", "keyevent", *events, "KEYCODE_ENTER"], stdout=subprocess.DEVNULL).returncode:
        raise RuntimeError("The emulator could not enter its disposable PIN.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="SSH alias of a disposable Linux base, or macos:/absolute/path/to/FaroServer")
    parser.add_argument("serial", help="unlocked emulator with an unpaired Faro debug APK and a screen lock")
    parser.add_argument("--ssh-config", type=Path)
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--check-notices", action="store_true", help="verify notification actions and reminder changes on the disposable emulator")
    parser.add_argument("--adb-port", type=int, default=5037)
    parser.add_argument("--screenshot", type=Path, help="new PNG to capture the paired Android chat")
    parser.add_argument("--desktop-socket", help="absolute path on the base to the private socket of a disposable guest desktop")
    parser.add_argument("--desktop-screenshot", type=Path, help="new PNG to capture the guest editor inside the Android client")
    parser.add_argument("--check-approval", action="store_true", help="test the system prompt with FARO_QA_EMULATOR_PIN")
    parser.add_argument("--restart-base", action="store_true", help="restart the isolated base while Faro is in the background")
    parser.add_argument("--upgrade-apk", type=Path, help="install a newer debug APK over the paired app and verify its draft, keys and history")
    parser.add_argument("--base-window", action="store_true", help="read the QR and revoke in the installed Faro Base window on a disposable Linux display")
    parser.add_argument("--shared-editor", help="absolute path of the empty UTF-8 editor fixture on a disposable Wayland desktop")
    args = parser.parse_args()
    if args.shared_editor and (not args.desktop_socket or not args.shared_editor.startswith("/")):
        parser.error("--shared-editor needs the disposable monitor socket and the path to its editor fixture")
    if args.host.startswith("macos:") and args.base_window:
        parser.error("--base-window opens the Debian base manager and needs a Linux host")
    if not re.fullmatch(r"emulator-[0-9]+", args.serial) or not valid_base_target(args.host):
        parser.error("Pass a disposable emulator serial and a base target.")
    if args.upgrade_apk and (not args.check_approval or not args.upgrade_apk.is_file() or not os.environ.get("ANDROID_HOME")):
        parser.error("--upgrade-apk requires an APK, ANDROID_HOME and --check-approval for the post-update signature.")
    if args.screenshot and args.screenshot.exists():
        parser.error("Choose a new screenshot filename.")
    socket_limit = 103 if args.host.startswith("macos:") else 107
    if args.desktop_socket and (not os.path.isabs(args.desktop_socket) or len(os.fsencode(args.desktop_socket)) > socket_limit):
        parser.error("Pass an absolute guest socket path within the base platform's length limit.")
    if args.desktop_screenshot and (not args.desktop_socket or args.desktop_screenshot.exists() or args.desktop_screenshot == args.screenshot):
        parser.error("Supply a desktop socket and a separate new PNG filename for its screenshot.")
    pin = os.environ.get("FARO_QA_EMULATOR_PIN", "")
    if args.check_approval and not re.fullmatch(r"[0-9]{4,16}", pin):
        parser.error("Set FARO_QA_EMULATOR_PIN to the disposable emulator's test PIN.")
    adb = [str(args.adb), "-P", str(args.adb_port), "-s", args.serial]
    if output(*adb, "shell", "getprop", "ro.kernel.qemu") != "1":
        parser.error("This test operates a disposable emulator.")
    bundle = "com.faro.mobile.debug"
    component = bundle + "/com.faro.mobile.MainActivity"
    if args.upgrade_apk:
        aapt = Path(os.environ["ANDROID_HOME"]) / "build-tools/36.0.0/aapt"
        candidate = re.search(r"^package: name='([^']+)' versionCode='(\d+)'", output(str(aapt), "dump", "badging", str(args.upgrade_apk)), re.M)
        def installed_code():
            return int(re.search(r"\bversionCode=(\d+)", output(*adb, "shell", "dumpsys", "package", bundle))[1])
        if not candidate or candidate[1] != bundle or int(candidate[2]) <= installed_code():
            parser.error("Supply a newer version of the same Android debug application.")
    output(*adb, "shell", "am", "start", "-n", component)
    wait_for(lambda: bundle in focused_window(adb), 15, "Unlock the disposable emulator so Faro can receive system approval prompts")
    with tempfile.TemporaryDirectory(prefix="faro-android-linux-") as tmp, contextlib.ExitStack() as stack:
        scratch = Path(tmp)
        log = stack.enter_context((scratch / "network.log").open("wb"))
        remote, guest, server, ports, owner, node = start_base(args.host, args.ssh_config, scratch, stack, log, args.desktop_socket)
        for key in ("control", "relay"):
            port = "tcp:" + str(int(ports[key]))
            output(*adb, "reverse", "--no-rebind", port, port)
            stack.callback(subprocess.run, [*adb, "reverse", "--remove", port], stdout=log, stderr=log)
        if args.upgrade_apk:
            # The new Android process must join the same disposable coordinator on cold start.
            fixture = "no_backup/qa-coordinator.port"
            subprocess.run([*adb, "shell", "-T", "run-as", bundle, "sh", "-c", shlex.quote("cat > " + fixture)],
                           input=struct.pack(">H", int(ports["control"])), check=True)
            stack.callback(subprocess.run, [*adb, "shell", "run-as", bundle, "rm", "-f", fixture], stdout=log, stderr=log)
        cdp = connect_webview(adb, bundle, stack, log)

        def web(action, **fixture):
            command = ["node", str(ROOT / "mobile/scripts/android-web-test.mjs"), cdp, action]
            with subprocess.Popen(command, stdin=subprocess.PIPE, text=True) as process:
                try:
                    process.stdin.write(json.dumps(fixture))
                    process.stdin.close()
                    if action in ("cancel", "confirm"):
                        operate_system_prompt(adb, action, pin)
                    if process.wait(timeout=125):
                        raise RuntimeError("Android WebView test failed during " + action)
                finally:
                    if process.poll() is None:
                        process.kill()

        if args.check_notices:
            if int(output(*adb, "shell", "getprop", "ro.build.version.sdk")) >= 33:
                output(*adb, "shell", "pm", "grant", bundle, "android.permission.POST_NOTIFICATIONS")
            try:
                web("notice-actions")
                verify_notice_actions(adb, bundle)
            finally:
                web("clear-notice-actions")

        message = "Faro Android QA " + uuid.uuid4().hex
        check_shared_fixture(remote, owner, args.shared_editor)
        controls = mobile_controls(remote, guest, owner, args.base_window)
        code = output(*remote, controls + " pair")
        if not code.startswith("faro://pair?d="):
            raise RuntimeError("Missing pairing code.")
        web("pair", control=ports["control"], code=code, message=message)
        devices = json.loads(output(*remote, owner + " devices"))
        if len(devices) != 1 or devices[0]["revoked"] or not devices[0]["publicKey"] or not devices[0]["node"]:
            raise RuntimeError("The base did not retain exactly one signed Android device.")
        if args.check_notices:
            verify_scheduled_reminders(remote, guest, node, adb, component, web)

        def capture(path):
            with path.open("xb") as image:
                subprocess.run([*adb, "exec-out", "screencap", "-p"], stdout=image, check=True)
        if args.screenshot:
            capture(args.screenshot)
        if args.check_approval:
            for action in ("cancel", "confirm"):
                web(action, publicKey=devices[0]["publicKey"])
            print("Android canceled one approval and verified one P-256 signature with the registered key.", flush=True)
        def desktop():
            return json.loads(output(*remote, owner + " desktop status"))
        if args.desktop_socket:
            web("desktop-open", shared=bool(args.shared_editor))
            if args.shared_editor:
                text = output(*remote, shlex.join(["cat", "--", args.shared_editor]))
                if text != "Faro Android · árbol y café 🎨":
                    raise RuntimeError("The disposable Wayland editor received different text.")
                print("Verified Android paste in the Wayland editor.", flush=True)
            if args.desktop_screenshot:
                capture(args.desktop_screenshot)
            web("desktop-give")
            wait_for(lambda: desktop()["holder"].startswith("chat:"), 8, "Android handoff to this chat")
            assigned = desktop()
        output(*adb, "shell", "am", "start", "-a", "android.settings.SETTINGS")
        return_at = time.monotonic() + 70
        if args.restart_base:
            restart_base(remote, guest, server, owner)
        time.sleep(max(0, return_at - time.monotonic()))
        returned = time.monotonic()
        output(*adb, "shell", "am", "start", "-n", component)
        if args.desktop_socket:
            resumed = desktop()
            if (resumed["session"], resumed["holder"]) != (assigned["session"], assigned["holder"]):
                raise RuntimeError("The guest session or its assigned chat changed during suspension.")
            web("desktop-return", shared=bool(args.shared_editor))
            wait_for(lambda: desktop()["holder"] == "owner", 8, "Android returned the desktop to the owner")
            print("Android recovered the guest editor and released control before sending the draft.", flush=True)
        web("send", message=message)
        query = """const db=new(require('node:sqlite').DatabaseSync)(process.argv[1],{readOnly:true});
const n=db.prepare("select count(*) as n from messages where role='user' and content=?").get(process.argv[2]).n;
process.exit(n===1?0:1)"""
        def committed(text):
            check = shlex.join([node, "-e", query, guest + "/data/faro/faro.db", text])
            return subprocess.run([*remote, check]).returncode == 0
        wait_for(lambda: committed(message), 15, "Exactly one Android message in the base")
        millis = round((time.monotonic() - returned) * 1000)
        report_resume(remote, guest, node)
        if args.upgrade_apk:
            draft = "Faro upgrade QA " + uuid.uuid4().hex
            web("prepare-upgrade", message=draft)
            output(*adb, "install", "-r", str(args.upgrade_apk))
            if installed_code() != int(candidate[2]):
                raise RuntimeError("Android did not install the expected update.")
            output(*adb, "shell", "am", "start", "-n", component)
            cdp = connect_webview(adb, bundle, stack, log)
            web("upgraded", history=message)
            web("confirm", publicKey=devices[0]["publicKey"])
            web("send-upgraded", message=draft)
            upgraded = json.loads(output(*remote, owner + " devices"))
            if len(upgraded) != 1 or any(upgraded[0][k] != devices[0][k] for k in ("id", "node", "publicKey", "revoked")):
                raise RuntimeError("The update changed the registered Android identity.")
            wait_for(lambda: committed(draft), 15, "Exactly one post-update message in the base")
            print("PASS Android package update: original registration and signature, history, draft and one committed send.", flush=True)
        output(*remote, controls + " revoke " + shlex.quote(devices[0]["id"]))
        web("revoked")
        if not committed(message) or (args.upgrade_apk and not committed(draft)):
            raise RuntimeError("The final number of committed user messages changed after revocation.")
        restarted = " with a base restart" if args.restart_base else ""
        print(f"PASS Android: paired, 70 s in background{restarted}, observed one stored message {millis} ms after launch, revocation observed.")


if __name__ == "__main__":
    main()
