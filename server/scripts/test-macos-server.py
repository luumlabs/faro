#!/usr/bin/env python3
"""Verify an extracted FaroServer with a disposable, unprivileged launchd job."""
import argparse
from http.client import HTTPConnection, HTTPResponse
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import secrets
import socket
import subprocess
import tempfile
import time
import uuid
from urllib.parse import parse_qs, urlsplit


def wait_for(check, description):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.3)
    raise RuntimeError(description)


def check_browser_callback(owner, status):
    key = secrets.token_hex(32)
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(5)
        stream.connect(str(owner))
        stream.sendall((f"CONNECT /local-chat HTTP/1.1\r\nHost: localhost\r\nX-Faro-Window: {key}\r\n"
                        f"X-Faro-Base: {status['baseId']}\r\n\r\n").encode())
        with HTTPResponse(stream) as handshake:
            handshake.begin()
            assert handshake.status == 200
        window = HTTPConnection("localhost", timeout=5)
        window.sock = stream
        window.request("POST", "/api/providers/chatgpt/connect", body="{}", headers={
            "Authorization": "Bearer " + key, "Content-Type": "application/json", "Origin": "faro-app://localhost",
        })
        with window.getresponse() as response:
            assert response.status == 200
            url = urlsplit(json.load(response)["url"])
    callback = urlsplit(parse_qs(url.query)["redirect_uri"][0])
    assert callback.hostname == "127.0.0.1" and callback.port == status["port"]
    browser = HTTPConnection(callback.hostname, callback.port, timeout=5)
    try:
        browser.request("GET", callback.path + "?error=access_denied")
        with browser.getresponse() as response:
            assert response.status == 200 and b"<title>Faro</title>" in response.read()
    finally:
        browser.close()


def test(package, root):
    cli = str((package / "bin/faro-server").resolve(strict=True))
    # The owner CLI discovers its ordinary Mac data and key locations in this disposable home.
    env = {"HOME": str(root), "PATH": "/usr/bin:/bin", "FARO_PRIVATE_TEST_VALUE": "unexported"}
    desktop = root / "Library/Application Support/Faro"
    desktop.mkdir(parents=True)
    marker = desktop / "faro.db"
    marker.write_bytes(b"preserve desktop")
    data = root / "Library/Application Support/Faro Server/data"
    agent = plistlib.loads(subprocess.check_output([cli, "launchd-plist"], env=env))
    daemon = plistlib.loads(subprocess.check_output([cli, "launchd-plist", "--system"], env=env))
    assert daemon.pop("UserName") == pwd.getpwuid(os.getuid()).pw_name and daemon == agent
    assert agent["EnvironmentVariables"] == {"HOME": str(root), "FARO_DATA_DIR": str(data)}
    assert agent["ProgramArguments"] == [cli, "serve"]
    assert agent["Umask"] == 0o077
    assert agent["Label"] == "com.luumlabs.faro.server"
    refused = subprocess.run([cli, "serve"], env={**env, "FARO_DATA_DIR": str(desktop)}, capture_output=True, timeout=10)
    assert refused.returncode != 0 and b"Faro.app" in refused.stderr
    # Avoid enrolling any node on a live Tailscale account in the launchd lifecycle test.
    tunnel = root / "test-tunnel"
    tunnel.write_text("#!/bin/sh\nexec /bin/cat >/dev/null\n")
    tunnel.chmod(0o700)
    agent["EnvironmentVariables"]["FARO_TSNET_BIN"] = str(tunnel)
    agent["Label"] += ".test." + uuid.uuid4().hex
    job = root / "service.plist"
    job.write_bytes(plistlib.dumps(agent))
    uid = os.getuid()
    domain = f"gui/{uid}"
    def ctl(*args, **kwargs):
        return subprocess.run(["/bin/launchctl", *args], text=True, capture_output=True, timeout=15, **kwargs)
    if ctl("print", domain).returncode:
        domain = f"user/{uid}"
    target = domain + "/" + agent["Label"]
    def pid():
        match = re.search(r"^\s*pid = (\d+)$", ctl("print", target).stdout, re.M)
        return int(match[1]) if match else None
    def status():
        result = subprocess.run([cli, "status"], env=env, capture_output=True, timeout=12)
        return json.loads(result.stdout) if result.returncode == 0 else None
    ctl("bootstrap", domain, str(job), check=True)
    try:
        before = wait_for(status, "launchd did not start the packaged base")
        initial_pid = wait_for(pid, "launchd did not publish the service PID")
        with socket.create_connection(("127.0.0.1", before["port"]), timeout=3):
            pass
        check_browser_callback(data / "owner.sock", before)
        collision = subprocess.run([cli, "serve"], env=env, capture_output=True, timeout=10)
        assert collision.returncode and b"already owns" in collision.stderr
        key = root / ".config/faro/server.key"
        original = key.read_bytes()
        assert len(original) == 32 and (key.stat().st_mode & 0o777) == 0o600
        stage = key.with_name(".server-key-" + secrets.token_hex(12))
        os.link(key, stage)
        ctl("kill", "SIGKILL", target, check=True)
        wait_for(lambda: (current := pid()) and current != initial_pid, "launchd did not replace the failed process")
        after = wait_for(status, "owner socket did not recover")
        assert after["baseId"] == before["baseId"] and key.read_bytes() == original
        assert after["port"] == before["port"], "A crash changed the redirect registered with the provider"
        assert not stage.exists() and key.stat().st_nlink == 1
        check_browser_callback(data / "owner.sock", after)
        assert marker.read_bytes() == b"preserve desktop" and set(desktop.iterdir()) == {marker}
    finally:
        ctl("bootout", target, check=True)
    wait_for(lambda: not status(), "the unloaded service still owns the socket")
    def foreground(extra_env=None):
        return subprocess.Popen([cli, "serve"], env={**env, "FARO_TSNET_BIN": str(tunnel), **(extra_env or {})},
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def one_boot():
        proc = foreground()
        try:
            current = wait_for(status, "the foreground service did not acquire its port")
            assert current["baseId"] == before["baseId"]
            check_browser_callback(data / "owner.sock", current)
            return current["port"]
        finally:
            proc.terminate()
            proc.wait(timeout=12)

    with socket.socket() as occupied:
        occupied.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        occupied.bind(("127.0.0.1", before["port"]))
        occupied.listen()
        assert one_boot() != before["port"], "a temporary port collision must keep the base accessible"
        fixed = foreground({"FARO_PORT": str(before["port"])})
        try:
            assert fixed.wait(timeout=10) != 0, "an explicitly configured port must not silently change"
        finally:
            if fixed.poll() is None:
                fixed.terminate()
                fixed.wait(timeout=12)
    assert one_boot() == before["port"], "the base did not recover its registered address after the collision cleared"
    print("PASS launchd crash recovery, stable browser callbacks, port collision and recovery, explicit port, exclusive ownership, identity and unload")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="faro-mac-", dir="/private/tmp") as scratch:
        test(args.package, Path(scratch))
