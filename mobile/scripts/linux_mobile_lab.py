"""Disposable Debian or macOS base, private coordinator and relay for native mobile tests."""
import contextlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import tempfile
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def wait_for(check, seconds, description, process=None):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        if process is not None and process.poll() is not None:
            raise RuntimeError(f"{description}: process exited ({process.returncode})")
        time.sleep(0.3)
    raise TimeoutError(description)


@contextlib.contextmanager
def channel(command, log, cwd=None, env=None):
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=log, stderr=log, cwd=cwd, env=env) as process:
        try:
            yield process
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.terminate()
                process.wait(timeout=10)


def base_command(server, command):
    server.stdin.write(command.encode("ascii") + b"\n")
    server.stdin.flush()


def wait_for_restart(remote, guest, server, owner, identity):
    wait_for(lambda: subprocess.run([*remote, f"test -e {guest}/restarted"]).returncode == 0,
             60, "Base restart while the phone is in the background", server)
    if json.loads(output(*remote, owner + " status"))["baseId"] != identity:
        raise RuntimeError("The restarted base lost its identity.")


def restart_base(remote, guest, server, owner):
    identity = json.loads(output(*remote, owner + " status"))["baseId"]
    base_command(server, "restart")
    wait_for_restart(remote, guest, server, owner, identity)


def check_shared_fixture(remote, owner, path):
    if not path:
        return
    # The fixture is a pre-authorized disposable display with a separate, empty text buffer.
    quoted = shlex.quote(path)
    subprocess.run([*remote, f"test -f {quoted} && test ! -s {quoted}"], check=True)
    state = json.loads(output(*remote, owner + " desktop status"))
    if state.get("platform") != "wayland" or not state.get("canPaste") or state["holder"] != "owner":
        raise ValueError("Expected an available disposable Wayland session with text input enabled.")


def report_resume(remote, guest, node):
    # Print only timing and attempt counts for this synthetic client. The full log contains private pairing details.
    script = r"""const text = require('node:fs').readFileSync(process.argv[1], 'utf8');
const matches = [...text.matchAll(/resumed [^\n]+?: away (\d+) s, ready in (\d+) ms, (\d+) tries/g)];
if (matches.length) console.log(matches.at(-1).slice(1).join(' '));"""
    sample = output(*remote, shlex.join([node, "-e", script, guest + "/base.log"]))
    if sample:
        away, ready, attempts = map(int, sample.split())
        print(f"Resume reported by the client: {ready} ms to authenticate, attempts={attempts}, away={away} s.", flush=True)


def mobile_controls(remote, guest, owner, graphical):
    if not graphical:
        return owner
    with (ROOT / "mobile/scripts/test-base-window.py").open("rb") as script:
        subprocess.run([*remote, f"umask 077 && cat > {guest}/test-base-window.py"], stdin=script, check=True)
    return (f"XDG_DATA_HOME={guest}/data GTK_A11Y=none GSK_RENDERER=cairo GDK_BACKEND=x11 "
            f"dbus-run-session -- xvfb-run -a /usr/bin/python3 {guest}/test-base-window.py")


def valid_base_target(host):
    if host.startswith("macos:"):
        return Path(host.removeprefix("macos:")).is_absolute()
    return bool(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_@.-]*", host))


def build_coordinator(scratch, os_name, arch):
    go = ROOT / ".toolchain/go/bin/go"
    module = ROOT / "native/tsnet"
    # Go excludes testdata from the production module graph. Build the coordinator
    # against the same checked sums, adding its test-only requirements in scratch.
    for source, target in (("go.mod", "network.mod"), ("go.sum", "network.sum")):
        shutil.copyfile(module / source, scratch / target)
    subprocess.run([str(go) if go.is_file() else "go", "build", "-mod=mod", f"-modfile={scratch / 'network.mod'}", "-tags", "ts_omit_webclient",
                    "-o", str(scratch / "mobile-network"), "./testdata/mobile-network"],
                   cwd=module, env={**os.environ, "GOWORK": "off", "GOOS": os_name, "GOARCH": arch, "CGO_ENABLED": "0", "GOTOOLCHAIN": "local"}, check=True)
    if (scratch / "network.sum").read_bytes() != (module / "go.sum").read_bytes():
        raise ValueError("The test coordinator requires dependencies outside the reviewed tunnel checksums.")


def macos_base(host, scratch, stack, log, desktop_socket):
    package = Path(host.removeprefix("macos:")).resolve(strict=True)
    cli, node, tunnel = (package / path for path in ("bin/faro-server", "node/bin/node", "bin/faro-tsnet"))
    if not all(os.access(path, os.X_OK) for path in (cli, node, tunnel)):
        raise ValueError("Expected an extracted FaroServer distribution.")
    build_coordinator(scratch, "darwin", "arm64")
    guest = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="faro-mobile-", dir="/private/tmp")))
    shutil.copy2(scratch / "mobile-network", guest / "mobile-network")
    fixture = ROOT / "mobile/scripts/linux-base-fixture.sh"
    clean_env = {k: v for k, v in os.environ.items() if not k.startswith("FARO_")}
    if desktop_socket:
        clean_env["FARO_DESKTOP_SOCKET"] = desktop_socket
    server = stack.enter_context(channel(["bash", str(fixture), str(cli), str(node), str(tunnel)], log, cwd=guest, env=clean_env))
    wait_for(lambda: (guest / "ready").exists(), 95, "Standalone macOS base startup", server)
    ports = json.loads((guest / "network.json").read_text())
    owner = shlex.join(["env", f"FARO_DATA_DIR={guest}/data/faro", str(cli)])
    return ["/bin/sh", "-c"], str(guest), server, ports, owner, str(node)


def start_base(host, ssh_config, scratch, stack, log, desktop_socket=None):
    if host.startswith("macos:"):
        if ssh_config:
            raise ValueError("An SSH config applies only to the Debian base.")
        return macos_base(host, scratch, stack, log, desktop_socket)
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-S", "none"]
    if ssh_config:
        ssh.extend(["-F", str(ssh_config.resolve())])
    remote = [*ssh, host]
    arch = {"aarch64": "arm64", "x86_64": "amd64"}[output(*remote, "uname -m")]
    subprocess.run([*remote, "command -v faro-server >/dev/null && test -x /opt/faro/bin/faro-tsnet"], check=True)

    build_coordinator(scratch, "linux", arch)
    guest = output(*remote, "mktemp -d /tmp/faro-ios.XXXXXXXX")
    if not re.fullmatch(r"/tmp/faro-ios\.[A-Za-z0-9]{8}", guest):
        raise ValueError("Unexpected guest temporary directory.")
    stack.callback(subprocess.run, [*remote, f"rm -rf -- {guest}"], check=False)
    for src, dest in ((scratch / "mobile-network", "mobile-network"), (ROOT / "mobile/scripts/linux-base-fixture.sh", "base.sh")):
        with src.open("rb") as stream:
            subprocess.run([*remote, f"cd {guest} && umask 077 && cat > {dest} && chmod 700 {dest}"], stdin=stream, check=True)
    desktop_env = "FARO_DESKTOP_SOCKET=" + shlex.quote(desktop_socket or "")
    server = stack.enter_context(channel([*remote, f"cd {guest} && {desktop_env} bash base.sh"], log))
    wait_for(lambda: subprocess.run([*remote, f"test -e {guest}/ready"]).returncode == 0, 95, "Linux base startup", server)
    ports = json.loads(output(*remote, f"cat {guest}/network.json"))
    forward = [*ssh, "-o", "ExitOnForwardFailure=yes"]
    for name in ("control", "relay"):
        port = int(ports[name])
        if not 0 < port < 65536:
            raise ValueError("Unexpected loopback port.")
        forward.extend(["-L", f"127.0.0.1:{port}:127.0.0.1:{port}"])
    stack.enter_context(channel([*forward, host, "cat >/dev/null"], log))
    owner = f"XDG_DATA_HOME={guest}/data faro-server"
    return remote, guest, server, ports, owner, "/opt/faro/bin/node"
