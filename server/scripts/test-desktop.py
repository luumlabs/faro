#!/usr/bin/env python3
"""Exercise an installed Faro Server and its isolated desktop through the owner CLI."""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"


def wait(check, message, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.25)
    raise RuntimeError(message)


def test(project, compose, agent_probe):
    def call(*args, data=None, check=True):
        return subprocess.run([*compose, *args], input=data, capture_output=True, check=check)

    def owner(*args, data=None, check=True):
        reply = call("exec", "-T", "faro", "faro-server", *args, data=data, check=check)
        return json.loads(reply.stdout) if check else reply

    def guest(*args, data=None, check=True):
        return call("exec", "-T", "desktop", "env", "XAUTHORITY=/tmp/faro-runtime/Xauthority", *args, data=data, check=check)

    def observe():
        picture = owner("desktop", "observe")
        assert picture["mime"] == "image/jpeg" and picture["holder"] == "owner"
        assert base64.b64decode(picture.pop("image"), validate=True).startswith(b"\xff\xd8\xff")
        return picture

    def action(frame, act, ident=None):
        return json.dumps(dict(session=frame["session"], frame=frame["frame"], id=ident or uuid.uuid4().hex, action=act)).encode()

    def send(act):
        return owner("desktop", "act", data=action(observe(), act))

    initial = owner("desktop", "status")
    assert initial["holder"] == "owner"
    base_id = owner("status")["baseId"]
    # A saved chat in the disposable base provides an independent check of the two storage lifecycles.
    fixture = """const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.XDG_DATA_HOME + '/faro/faro.db', { timeout: 5000 });
const stamp = new Date().toISOString(), agent = db.prepare('SELECT id FROM agents LIMIT 1').get().id;
db.exec('BEGIN');
db.prepare('INSERT INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run('desk_test',agent,'Desktop test',stamp,stamp);
db.prepare("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)").run('desk_message','desk_test','user','Independent history',stamp);
db.exec('COMMIT');
db.close();"""
    call("exec", "-T", "-w", "/opt/faro/server", "faro", "node", "-e", fixture)
    info = json.loads(subprocess.check_output(["docker", "inspect", call("ps", "-q", "desktop").stdout.decode().strip()]))[0]
    assert info["HostConfig"]["ReadonlyRootfs"] and info["HostConfig"]["NetworkMode"] == "none"
    assert info["Config"]["User"] == "desktop" and "ALL" in info["HostConfig"]["CapDrop"]
    assert {m["Destination"] for m in info["Mounts"]} == {"/home/desktop", "/run/faro-desktop"}
    read_only = guest("sh", "-c", "test ! -e /var/lib/faro-keys && test ! -e /var/run/docker.sock && test ! -e /var/lib/faro-data", check=False)
    assert read_only.returncode == 0

    # The lease clock and unchanged-image response use the same implementation as the Unix broker.
    lease_check = """import sys
from unittest.mock import patch
sys.path.insert(0, '/usr/local/lib/faro')
from bridge import Desktop
from desktop_session import PERSON_IDLE_SECONDS, Refused
desk = Desktop()
person = 'person:' + 'b'*64
with patch('desktop_session.time.monotonic', return_value=10):
    desk.transfer(person)
    picture = desk.handle(dict(op='observe', actor=person))
    assert picture['image'] and picture['frame']
    for _ in range(5):
        next_frame = desk.handle(dict(op='observe', actor=person, after=picture['frame']))
        if next_frame.get('unchanged'):
            assert 'image' not in next_frame
            break
        picture = next_frame
    else: raise AssertionError('No stable frame')
with patch('desktop_session.time.monotonic', return_value=10 + PERSON_IDLE_SECONDS-1):
    assert desk.handle(dict(op='status'))['holder'] == person
with patch('desktop_session.time.monotonic', return_value=10 + PERSON_IDLE_SECONDS):
    assert desk.handle(dict(op='status'))['holder'] == 'owner'
    try: desk.handle(dict(op='observe',actor=person))
    except Refused as exc: assert str(exc) == 'control_held'
    else: raise AssertionError('Expired device retained its lease')
    assert not desk.frames and not desk.latest
"""
    guest("python3", "-", data=lease_check.encode())

    original = observe()
    assert send({"kind": "resize", "size": "1024x768"})["outcome"] == "dispatched"
    assert (observe()["width"], observe()["height"]) == (1024, 768)
    stale = owner("desktop", "act", data=action(original, {"kind": "click", "x": 100, "y": 100}), check=False)
    assert stale.returncode != 0 and stale.stderr.decode().strip() in {
        "The desktop changed. Observe it again before acting.",
        "El escritorio ha cambiado. Vuelve a mirarlo antes de actuar.",
    }, stale.stderr
    send({"kind": "open", "app": "editor"})
    def title():
        return guest("xdotool", "getactivewindow", "getwindowname", check=False).stdout.decode().lower()
    wait(lambda: "mousepad" in title(), "Editor did not open.")
    message = "Faro — árbol, pingüino y café"
    once = action(observe(), {"kind": "text", "text": message})
    assert owner("desktop", "act", data=once)["duplicate"] is False
    assert owner("desktop", "act", data=once)["duplicate"] is True
    wait(lambda: "*" in title(), "The editor did not accept Unicode input.")
    send({"kind": "key", "key": "ctrl+shift+s"})
    wait(lambda: "save" in title(), "The editor did not open its save dialog.")
    send({"kind": "key", "key": "ctrl+l"})
    path = "/home/desktop/Documents/guest-proof.txt"
    send({"kind": "text", "text": path})
    send({"kind": "key", "key": "Return"})
    wait(lambda: guest("test", "-s", path, check=False).returncode == 0, "The editor did not save its document.")
    assert guest("cat", path).stdout.decode().rstrip("\n") == message

    held = observe()
    changed = owner("desktop", "assign", "desk_test")
    assert changed["holder"] == "chat:desk_test"
    wrong = owner("desktop", "act", data=action(held, {"kind": "key", "key": "Return"}), check=False)
    assert wrong.returncode != 0 and wrong.stderr.decode().strip() in {
        "Another participant holds this desktop.",
        "Otro participante tiene el control del escritorio.",
    }, wrong.stderr
    assert owner("desktop", "take")["holder"] == "owner"
    assert owner("desktop", "act", data=action(held, {"kind": "key", "key": "Return"}), check=False).returncode != 0

    call("restart", "desktop")
    wait(lambda: owner("desktop", "status", check=False).returncode == 0, "Guest did not recover.")
    assert owner("desktop", "status")["session"] != initial["session"]
    assert guest("cat", path).stdout.decode().rstrip("\n") == message
    assert owner("desktop", "act", data=once, check=False).returncode != 0
    call("rm", "-s", "-f", "desktop")
    subprocess.run(["docker", "volume", "rm", project + "_desktop-home"], check=True, stdout=subprocess.DEVNULL)
    call("up", "-d", "--no-build", "--wait", "desktop")
    assert guest("test", "-e", path, check=False).returncode != 0
    assert owner("status")["baseId"] == base_id
    query = """const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.XDG_DATA_HOME + '/faro/faro.db', { readOnly: true, timeout: 5000 });
if (db.prepare("SELECT content FROM messages WHERE id='desk_message'").get()?.content !== 'Independent history') process.exit(1)"""
    call("exec", "-T", "-w", "/opt/faro/server", "faro", "node", "-e", query)
    if agent_probe:
        probe = call("exec", "-T", "-w", "/opt/faro/server", "-e", "FARO_SERVER_ONLY=1", "-e", "FARO_TEST_ISOLATED_GUEST=1",
                     "faro", "node", "--input-type=module", data=agent_probe.read_bytes(), check=False)
        print(probe.stdout.decode(), flush=True)
        if probe.returncode:
            raise RuntimeError(probe.stderr.decode() or "Agent and paired-device tests failed.")
    print("PASS: private desktop, real editor, Unicode saved once, resize, stale frame, transfer, restart, and independent chat recovery.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server_image")
    parser.add_argument("desktop_image")
    parser.add_argument("--platform", choices=("linux/amd64", "linux/arm64"))
    parser.add_argument("--agent-probe", type=Path, help="esbuild ESM bundle of server/test/guest-desktop.test.ts")
    args = parser.parse_args()
    project = "faro-guest-" + uuid.uuid4().hex[:12]
    with tempfile.TemporaryDirectory() as scratch:
        override = Path(scratch) / "images.json"
        services = {"faro": {"image": args.server_image, "network_mode": "none"}, "desktop": {"image": args.desktop_image}}
        if args.platform:
            for service in services.values():
                service["platform"] = args.platform
        override.write_text(json.dumps({"services": services}))
        compose = ["docker", "compose", "-p", project, "-f", str(DEPLOY / "compose.yaml"), "-f", str(DEPLOY / "compose.desktop.yaml"), "-f", str(override)]
        try:
            subprocess.run([*compose, "up", "-d", "--no-build", "--wait", "--wait-timeout", "90"], check=True)
            test(project, compose, args.agent_probe)
        finally:
            subprocess.run([*compose, "down", "--volumes", "--timeout", "8"], check=True)


if __name__ == "__main__":
    main()
