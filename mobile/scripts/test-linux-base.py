#!/usr/bin/env python3
"""Test the iOS client against a packaged base using Xcode and an isolated private network."""
import argparse
import base64
import ipaddress
import contextlib
import json
import os
from pathlib import Path
import re
import select
import shlex
import subprocess
import tempfile
import time
import uuid

from linux_mobile_lab import ROOT, base_command, check_shared_fixture, mobile_controls, output, report_resume, restart_base, start_base, valid_base_target, wait_for, wait_for_restart


def report_native_path(sim):
    # This simulator is disposable. Inspect only the tunnel's messages, and emit fixed categories, never its addresses.
    cmd = ["xcrun", "simctl", "spawn", sim, "log", "show", "--last", "2m", "--info", "--debug",
           "--style", "ndjson", "--predicate", 'subsystem == "faro.tailscale"']
    try:
        output = subprocess.run(cmd, capture_output=True, text=True, timeout=8, check=True).stdout
    except (subprocess.SubprocessError, OSError):
        return
    counts = {"dialFailures": 0, "timedOut": 0, "noRequestLine": 0, "refusedLoopback": 0,
              "pendingDialsFull": 0, "nativeAnswered": 0, "refreshRequested": 0, "refreshed": 0, "refreshUnavailable": 0, "reopenRequested": 0, "closed": 0, "reopened": 0}
    for line in output.splitlines():
        try:
            message = json.loads(line).get("eventMessage", "").lower()
        except (ValueError, AttributeError):
            continue
        if "dial " in message and " failed:" in message:
            counts["dialFailures"] += 1
            counts["timedOut"] += int("deadline" in message or "timed out" in message)
        counts["noRequestLine"] += int("no request line in time" in message)
        counts["refusedLoopback"] += int("no tunnel secret" in message)
        counts["pendingDialsFull"] += int("too many pending dials" in message)
        counts["nativeAnswered"] += int("wake probe: native response" in message)
        counts["refreshRequested"] += int("wake probe: native path did not answer" in message)
        counts["refreshed"] += int("wake probe: control session refreshed" in message)
        counts["refreshUnavailable"] += int("wake probe: control refresh unavailable" in message)
        counts["reopenRequested"] += int("wake probe: two independent reads failed" in message)
        counts["closed"] += int("wake probe: previous node closed" in message)
        counts["reopened"] += int("wake probe: persisted node settled" in message)
    print("QA native tunnel:", counts, flush=True)


def diagnose_path(remote, owner, node, code, original, document, test, local_guest=None):
    # Called only after the delivery budget has expired. Never print the pairing code, addresses or forwarder secrets.
    payload = code.split("?d=", 1)[1]
    paired = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["h"].rstrip(".").lower()
    current = json.loads(output(*remote, owner + " status"))
    net = current["network"]
    allowed = ipaddress.ip_network("100.64.0.0/10")
    def peer_ip(raw):
        try:
            return ipaddress.ip_address(raw) in allowed
        except ValueError:
            return False
    if not (paired.endswith(".faro-qa.ts.net") or peer_ip(paired)):
        raise ValueError("The diagnostic requires a disposable test-network destination.")
    address = next((v for v in net.get("ips", []) if peer_ip(v)), None)
    if not address:
        raise ValueError("The restarted fixture advertises no test-network IPv4 address.")
    port = int(current["port"])
    if not 0 < port < 65536:
        raise ValueError("Invalid test-server port")
    loopback = """fetch('http://127.0.0.1:'+process.argv[1]+'/api/health', {signal:AbortSignal.timeout(2500)})
.then(async r => console.log(r.status===200 && (await r.json()).name==='Faro' ? 'yes':'no')).catch(()=>console.log('no'))"""
    base_healthy = output(*remote, shlex.join([node, "-e", loopback, str(port)])) == "yes"
    print("QA base:", {"localHealth": base_healthy, "sameBaseId": original["baseId"] == current["baseId"],
                       "pairedIsName": not peer_ip(paired), "sameDns": original["network"].get("dnsName") == net.get("dnsName"),
                       "overlappingIp": bool(set(original["network"].get("ips", [])) & set(net.get("ips", [])))}, flush=True)
    def run_probes(first, second):
        signal = document("faro-path-request")
        temporary = signal.with_suffix(".tmp")
        result = document("faro-path-result")
        result.unlink(missing_ok=True)
        temporary.write_text(json.dumps({"paired": first, "ip": second}))
        temporary.replace(signal)
        wait_for(result.exists, 15, "Read-only tailnet probes after the expired measurement", test)
        raw = json.loads(result.read_text())
        samples = {}
        for target in ("paired", "ip"):
            sample = raw[target]
            if (sample.get("stage") not in ("forwarder", "http") or type(sample.get("faro")) is not bool
                    or type(sample.get("status")) is not int or not 0 <= sample["status"] <= 599
                    or type(sample.get("ms")) is not int or not 0 <= sample["ms"] <= 60_000):
                raise ValueError("Invalid diagnostic sample")
            samples[target] = {k: sample[k] for k in ("stage", "status", "faro", "ms")}
        status = raw["native"]
        if (status["state"] not in ("stopped", "starting", "running", "needsLogin", "needsMachineAuth", "error", "unavailable")
                or type(status["forwarders"]) is not int or type(status["hasAddress"]) is not bool):
            raise ValueError("Invalid diagnostic native state")
        safe_status = {k: status[k] for k in ("state", "forwarders", "hasAddress")}
        if isinstance(raw.get("pathMetrics"), dict):
            metrics = raw["pathMetrics"]
            safe_status["path"] = {k: metrics[k] for k in ("inMap", "inEngine", "inMagicSock", "peerOnline", "usesNetstack", "disco", "tsmp", "directTCP") if type(metrics.get(k)) is bool}
            frames = metrics.get("waits", {})
            if isinstance(frames, dict):
                safe_status["stackCounts"] = {k: v for k, v in frames.items() if re.fullmatch(r"[a-zA-Z().*]{1,64}", k) and type(v) is int and 0 < v < 10000}
        return samples, safe_status
    samples, status = run_probes(paired, address)
    print("QA iPad path probes:", samples, status, flush=True)
    if local_guest is None:
        return
    # Introduce the independent node only after the original two-node measurement.
    with subprocess.Popen([str(local_guest / "mobile-network"), "witness", str(local_guest), address],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as witness:
        try:
            if not select.select([witness.stdout], [], [], 20)[0]:
                raise TimeoutError("The disposable witness did not start")
            info = json.loads(witness.stdout.readline())
            if type(info.get("baseTCP")) is not bool or not peer_ip(info.get("address", "")) or info["address"] == address:
                raise ValueError("Invalid disposable witness result")
            print("QA independent peer to base TCP:", info["baseTCP"], flush=True)
            controls, witness_status = run_probes(address, info["address"])
            print("QA iPad to original base and independent peer:", {"base": controls["paired"], "witness": controls["ip"]}, witness_status, flush=True)
        finally:
            witness.stdin.close()
            try:
                witness.wait(timeout=4)
            except subprocess.TimeoutExpired:
                witness.kill()
                witness.wait()


def run_test(host, template, ssh_config, scratch, stack, args):
    simctl = ["xcrun", "simctl"]
    devices = json.loads(output(*simctl, "list", "devices", "available", "-j"))["devices"]
    model = next(((runtime, device["deviceTypeIdentifier"]) for runtime, entries in devices.items()
                  for device in entries if device["udid"] == template and ".iOS-" in runtime), None)
    if not model:
        raise ValueError("Pass an available iOS simulator UDID as the template.")
    # Xcode can embed a previously built tunnel even when the checkout contains newer recovery code.
    verify_tunnel = ["bash", str(ROOT / "native/ios/check-tailscalekit.sh")]
    if subprocess.run(verify_tunnel, cwd=ROOT).returncode:
        subprocess.run(["bash", str(ROOT / "native/ios/build-tailscalekit.sh")], cwd=ROOT, check=True)
        subprocess.run(verify_tunnel, cwd=ROOT, check=True)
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
    initial_base = json.loads(output(*remote, owner + " status")) if args.diagnose_path else None
    code = output(*remote, controls + " pair")
    if not code.startswith("faro://pair?d="):
        raise ValueError("The base did not issue a pairing code.")
    message = f"Faro Linux mobile test {uuid.uuid4()}"
    docs = Path(output(*simctl, "get_app_container", sim, bundle, "data")) / "Documents"
    with os.fdopen(os.open(docs / "faro-linux-fixture.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as fixture:
        json.dump({"controlPort": ports["control"], "code": code, "message": message, "backgroundSeconds": args.background_seconds,
                   "offlineOnReturn": args.offline_on_return, "diagnosePath": args.diagnose_path, "interruptMobileTunnel": args.interrupt_mobile_tunnel, "desktop": bool(args.desktop_socket), "captureDesktop": bool(args.desktop_screenshot),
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
            try:
                wait_for(lambda: subprocess.run([*remote, query]).returncode == 0, 25, "One committed message after returning", test)
            except (TimeoutError, RuntimeError):
                # The test may still be foregrounded. Record only its bounded state, never the draft or pairing data.
                sample = document("faro-resume-sample")
                if sample.exists():
                    print("Last client state:", json.loads(sample.read_text()), flush=True)
                report_resume(remote, guest, node)
                if initial_base is not None and test.poll() is None:
                    try:
                        diagnose_path(remote, owner, node, code, initial_base, document, test, Path(guest) if host.startswith("macos:") else None)
                        # Observe delayed deliveries separately; the primary deadline above still fails.
                        try:
                            wait_for(lambda: subprocess.run([*remote, query]).returncode == 0, 35, "late delivery", test)
                        except (TimeoutError, RuntimeError):
                            print("QA late delivery: none in the extra observation window.", flush=True)
                        else:
                            print(f"QA late delivery: first stored message {round((time.monotonic() - launch) * 1000)} ms after launch.", flush=True)
                    except (KeyError, OSError, TypeError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
                        print("QA path diagnostics unavailable:", type(error).__name__, flush=True)
                raise
            stored_ms = round((time.monotonic() - launch) * 1000)
            wait_for(lambda: document("faro-linux-sent").exists(), 8, "Client observed the send", test)
            timings = json.loads(document("faro-linux-sent").read_text())
            report_resume(remote, guest, node)
            if args.interrupt_mobile_tunnel:
                if timings.get("sameIdentityAfterReopen") != 1:
                    raise RuntimeError("The mobile node identity did not survive the injected packet interface interruption.")
                print("QA mobile virtual interface interrupted; replacement retained the same authenticated identity and IP.", flush=True)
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
            if args.diagnose_path:
                report_native_path(sim)
            if test.poll() is None:
                test.terminate()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="SSH alias of a disposable Linux base, or macos:/absolute/path/to/FaroServer")
    parser.add_argument("template", help="UDID of an existing simulator; the test creates its own")
    parser.add_argument("--ssh-config", type=Path)
    parser.add_argument("--diagnose-path", action="store_true", help="After a failed resume, probe the isolated base over its paired target and tailnet IP.")
    parser.add_argument("--interrupt-mobile-tunnel", action="store_true", help="Interrupt the real packet interface inside the disposable simulator and verify the recovered node identity.")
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

    if args.interrupt_mobile_tunnel and (not args.offline_on_return or args.background_seconds < 60):
        parser.error("--interrupt-mobile-tunnel requires --offline-on-return and at least 60 seconds in the background")
    if args.background_seconds < 1:
        parser.error("Use a positive background duration in seconds.")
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
