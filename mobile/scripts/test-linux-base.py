#!/usr/bin/env python3
"""Test the iOS client against a packaged base using Xcode and an isolated private network."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
import time
import uuid

from linux_mobile_lab import ROOT, base_command, check_shared_fixture, mobile_controls, output, report_resume, restart_base, start_base, valid_base_target, wait_for, wait_for_restart


def run_test(host, template, ssh_config, scratch, stack, args):
    simctl = ["xcrun", "simctl"]
    devices = json.loads(output(*simctl, "list", "devices", "available", "-j"))["devices"]
    model = next(((runtime, device["deviceTypeIdentifier"]) for runtime, entries in devices.items()
                  for device in entries if device["udid"] == template and ".iOS-" in runtime), None)
    if not model:
        raise ValueError("Pass an available iOS simulator UDID as the template.")
    runtime, device_type = model
    sim = output(*simctl, "create", "Faro Linux integration", device_type, runtime)
    stack.callback(subprocess.run, [*simctl, "delete", sim], check=False)
    subprocess.run([*simctl, "boot", sim], check=True)
    stack.callback(subprocess.run, [*simctl, "shutdown", sim], check=False)

    log = stack.enter_context((scratch / "test.log").open("wb"))
    for command in (["npm", "run", "build", "-w", "ui"], ["npm", "run", "sync", "-w", "mobile"]):
        subprocess.run(command, cwd=ROOT, stdout=log, stderr=log, check=True)
    subprocess.run([*simctl, "bootstatus", sim, "-b"], stdout=log, check=True)
    derived = scratch / "DerivedData"
    destination = f"platform=iOS Simulator,id={sim}"
    subprocess.run(["xcodebuild", "build-for-testing", "-project", "mobile/ios/App/App.xcodeproj",
                    "-scheme", "StoreTests", "-destination", destination, "-derivedDataPath", str(derived),
                    "-clonedSourcePackagesDirPath", str(ROOT / "mobile/build/SourcePackages"),
                    "-parallel-testing-enabled", "NO", "FARO_DISTRIBUTION=github"], cwd=ROOT, stdout=log, stderr=log, check=True)
    products = derived / "Build/Products"
    app = products / "Debug-iphonesimulator/App.app"
    bundle = output("/usr/libexec/PlistBuddy", "-c", "Print CFBundleIdentifier", str(app / "Info.plist"))
    subprocess.run([*simctl, "install", sim, str(app)], check=True)

    remote, guest, server, ports, owner, node = start_base(host, ssh_config, scratch, stack, log, args.desktop_socket)
    controls = mobile_controls(remote, guest, owner, args.base_window)
    check_shared_fixture(remote, owner, args.shared_editor)
    code = output(*remote, controls + " pair")
    if not code.startswith("faro://pair?d="):
        raise ValueError("The base did not issue a pairing code.")
    message = f"Faro Linux mobile test {uuid.uuid4()}"
    docs = Path(output(*simctl, "get_app_container", sim, bundle, "data")) / "Documents"
    with os.fdopen(os.open(docs / "faro-linux-fixture.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as fixture:
        json.dump({"controlPort": ports["control"], "code": code, "message": message, "backgroundSeconds": args.background_seconds,
                   "offlineOnReturn": args.offline_on_return, "desktop": bool(args.desktop_socket), "captureDesktop": bool(args.desktop_screenshot),
                   "branchNavigation": bool(args.branch_screenshot), "sharedEditor": bool(args.shared_editor)}, fixture)

    command = ["xcodebuild", "test-without-building", "-xctestrun", str(next(products.glob("*.xctestrun"))),
               "-destination", destination, "-parallel-testing-enabled", "NO", "-only-testing:StoreTests/LinuxBaseTests"]
    with subprocess.Popen(command, stdout=log, stderr=log) as test:
        try:
            # Xcode may relocate the data container when installing its test host.
            def document(name):
                container = output(*simctl, "get_app_container", sim, bundle, "data")
                return Path(container) / "Documents" / name

            if args.branch_screenshot:
                wait_for(lambda: document("faro-branches-visible").exists(), 120, "Trunk and branches visible", test)
                navigation = json.loads(document("faro-branches-visible").read_text())
                print(f"Navigation selected {navigation['selected']} sections. Rendered lighthouse exposures: "
                      f"{navigation['poses']} of {navigation['expected']}. Static original: {navigation['stillFirst']}. "
                      f"Gradient-free controls: {navigation['gradientFree']}. Touch targets at least 44 pt: {navigation['touchSize']}.")
                subprocess.run([*simctl, "io", sim, "screenshot", str(args.branch_screenshot)], stdout=log, stderr=log, check=True)
                document("faro-branches-captured").touch()

            if args.desktop_socket:
                if args.shared_editor:
                    wait_for(lambda: document("faro-shared-paste").exists(), 150, "iOS paste into shared monitor", test)
                    text = output(*remote, shlex.join(["cat", "--", args.shared_editor]))
                    if text != "Faro móvil · árbol y café 🎨":
                        raise RuntimeError("The disposable Wayland editor received different text.")
                    print("Verified iOS paste in the Wayland editor.", flush=True)
                else:
                    wait_for(lambda: document("faro-desktop-document").exists(), 210, "Desktop save and display", test)
                    filename = document("faro-desktop-document").read_text()
                    if not re.fullmatch(r"Cuaderno Faro [A-Fa-f0-9]{8}\.txt", filename):
                        raise ValueError("Unexpected desktop test filename.")
                    if args.desktop_documents:
                        path = args.desktop_documents.rstrip("/") + "/" + filename
                        if output(*remote, shlex.join(["cat", "--", path])) != "Faro móvil · árbol y café":
                            raise RuntimeError("The guest file differs from the text sent by iOS.")
                    print("Desktop document saved in the guest:", filename, flush=True)
                if args.desktop_screenshot:
                    snapshot = scratch / "desktop.png"
                    subprocess.run([*simctl, "io", sim, "screenshot", str(snapshot)], check=True, stdout=log, stderr=log)
                    with args.desktop_screenshot.open("xb") as stream:
                        stream.write(snapshot.read_bytes())
                    document("faro-desktop-captured").touch()
            wait_for(lambda: document("faro-linux-ready").exists(), 120, "Pairing and draft", test)
            registered = json.loads(output(*remote, owner + " devices"))
            if len(registered) != 1 or registered[0]["revoked"] or not registered[0]["node"] or not registered[0]["publicKey"]:
                raise RuntimeError("The new base did not register exactly one signed tailnet device.")
            subprocess.run([*simctl, "launch", sim, "com.apple.Preferences"], stdout=log, check=True)
            returned_at = time.monotonic() + args.background_seconds
            if args.offline_on_return:
                identity = json.loads(output(*remote, owner + " status"))["baseId"]
                base_command(server, "stop")
                wait_for(lambda: subprocess.run([*remote, f"test -e {guest}/stopped"]).returncode == 0,
                         40, "Base shutdown while the client is away", server)
            elif args.restart_base:
                restart_base(remote, guest, server, owner)
            time.sleep(max(0, returned_at - time.monotonic()))
            launch = time.monotonic()
            subprocess.run([*simctl, "launch", sim, bundle], stdout=log, check=True)
            if args.offline_on_return:
                wait_for(lambda: document("faro-linux-offline").exists(), 25, "Client retained its draft while the base was offline", test)
                restart_at = time.monotonic()
                base_command(server, "start")
                wait_for_restart(remote, guest, server, owner, identity)
                base_ready_at = time.monotonic()
                print(f"iOS preserved the draft while offline. Requested base restart {round((restart_at - launch) * 1000)} ms "
                      f"after launch. Verified base identity and network {round((base_ready_at - launch) * 1000)} ms after launch.", flush=True)
            verify = """const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], {readOnly:true});
const row = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role='user' AND content=?").get(process.argv[2]);
process.exit(row.n === 1 ? 0 : 1)"""
            query = shlex.join([node, "-e", verify, f"{guest}/data/faro/faro.db", message])
            wait_for(lambda: subprocess.run([*remote, query]).returncode == 0, 25, "One committed message after returning", test)
            stored_ms = round((time.monotonic() - launch) * 1000)
            wait_for(lambda: document("faro-linux-sent").exists(), 8, "Client observed the send", test)
            timings = json.loads(document("faro-linux-sent").read_text())
            report_resume(remote, guest, node)
            device = shlex.quote(registered[0]["id"])
            output(*remote, f"{controls} revoke {device}")
            if test.wait(timeout=45) != 0:
                raise RuntimeError("The iOS test failed after revocation.")
            if re.search(r'\("faro\.notices"\), was created over 30 seconds ago', (scratch / "test.log").read_text(errors="replace")):
                raise RuntimeError("Faro held the iOS notice background task beyond its 20-second grace period.")
            subprocess.run([*remote, query], check=True)
            restart = " with a base restart" if args.restart_base else ""
            if args.offline_on_return:
                restart = " with the base offline on return"
            print(f"PASS {device_type}: paired, backgrounded for {args.background_seconds} s{restart}; "
                  f"chat writable {timings['writableMs']} ms and composer cleared {timings['sentMs']} ms after activation; "
                  f"observed one stored message {stored_ms} ms after launch; revocation observed.")
        finally:
            if test.poll() is None:
                test.terminate()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="SSH alias of a disposable Linux base, or macos:/absolute/path/to/FaroServer")
    parser.add_argument("template", help="UDID of an existing simulator; the test creates its own")
    parser.add_argument("--ssh-config", type=Path)
    parser.add_argument("--restart-base", action="store_true", help="restart the isolated base while the app is in the background")
    parser.add_argument("--background-seconds", type=int, default=70, help="time spent in Settings before returning (default 70)")
    parser.add_argument("--offline-on-return", action="store_true", help="restart the base only after the foreground app observes the outage")
    parser.add_argument("--base-window", action="store_true", help="read the QR and revoke in the installed Faro Base window on a disposable Linux display")
    parser.add_argument("--desktop-socket", help="private socket of a disposable Linux guest, whose editor the test will operate")
    parser.add_argument("--desktop-screenshot", type=Path, help="new PNG file for the iOS desktop panel")
    parser.add_argument("--desktop-documents", help="guest Documents directory on the Linux test host to independently check the saved file")
    parser.add_argument("--branch-screenshot", type=Path, help="capture the branch picker and verify switching back to a branch draft")
    parser.add_argument("--shared-editor", help="absolute path of the empty UTF-8 text fixture on a disposable Wayland desktop")
    args = parser.parse_args()
    if args.branch_screenshot and (args.branch_screenshot.exists() or args.branch_screenshot.suffix.lower() != ".png"):
        parser.error("Supply a new PNG path for the branch picker.")
    if args.shared_editor and (not args.desktop_socket or args.desktop_documents or not args.shared_editor.startswith("/")):
        parser.error("--shared-editor needs the disposable monitor socket and the path to its editor fixture")

    if args.background_seconds <= 60:
        parser.error("Use more than one minute to exercise long-background recovery.")
    if args.host.startswith("macos:") and args.base_window:
        parser.error("--base-window opens the Debian base manager and needs a Linux host")
    socket_limit = 103 if args.host.startswith("macos:") else 107
    if args.desktop_socket and (not args.desktop_socket.startswith("/") or len(args.desktop_socket.encode()) > socket_limit):
        parser.error("Pass an absolute Unix socket path on the base within its platform's length limit.")
    if args.desktop_screenshot and (not args.desktop_socket or args.desktop_screenshot.exists()):
        parser.error("Choose a new output file and supply --desktop-socket.")
    if args.desktop_documents and (not args.desktop_socket or not args.desktop_documents.startswith("/")):
        parser.error("Supply the desktop socket and an absolute guest Documents directory.")
    if not valid_base_target(args.host):
        parser.error("Pass an SSH alias or macos:/absolute/path/to/FaroServer.")
    with tempfile.TemporaryDirectory(prefix="faro-linux-mobile-") as directory:
        scratch = Path(directory)
        try:
            with contextlib.ExitStack() as stack:
                run_test(args.host, args.template, args.ssh_config, scratch, stack, args)
        except Exception:
            # Native verbose logs can contain the synthetic bearer. Print only test diagnostics.
            if (scratch / "test.log").exists():
                for line in (scratch / "test.log").read_text(errors="replace").splitlines():
                    if "error: -[StoreTests.LinuxBaseTests" in line or "error: emit-module" in line or re.search(r"LinuxBaseTests\.swift:\d+:\d+: error:", line):
                        print(line)
            raise


if __name__ == "__main__":
    main()
