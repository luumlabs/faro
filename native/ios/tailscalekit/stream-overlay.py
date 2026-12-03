"""Prepare the pinned libtailscale stream for the Go network poller on Darwin."""
import json
import sys
from pathlib import Path

source = Path(sys.argv[1]).resolve() / "tailscale.go"
build = Path(sys.argv[2]).resolve()
original = source.read_text()
anchor = '\tr := os.NewFile(uintptr(fds[1]), "socketpair-r")'
if original.count(anchor) != 1:
    raise SystemExit("libtailscale stream initialization changed; review the Darwin socket setup")

# os.NewFile registers a caller-owned socket with the runtime poller only if
# O_NONBLOCK is already set. A blocking Darwin reader can stay asleep on FIN.
setup = """\tif err := syscall.SetNonblock(fds[1], true); err != nil {
\t\tsyscall.Close(fds[0])
\t\tsyscall.Close(fds[1])
\t\treturn err
\t}
"""
patched = build / "tailscale.go"
patched.write_text(original.replace(anchor, setup + anchor))
overlay = {str(source): str(patched)}
if len(sys.argv) == 4:
    test = Path(sys.argv[3]).resolve()
    overlay[str(source.parent / "faro_stream_test.go")] = str(test)
    overlay[str(source.parent / "faro_wake_fixture.go")] = str(test.with_name("wake_fixture.go"))
(build / "stream.json").write_text(json.dumps({"Replace": overlay}))
