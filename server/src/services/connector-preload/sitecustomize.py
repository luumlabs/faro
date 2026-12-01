"""
Python's counterpart of keys.cjs: loaded at start-up (Python imports `sitecustomize` from PYTHONPATH) by a third-party
connector that Faro runs from its own installed tool. The values the person typed for it come as the first line on its
stdin and are set in os.environ before the connector's code loads; they are never in the environment the process was
started with (any process of the same user can read that: sysctl KERN_PROCARGS2). One line and not a byte more is read,
so the connector's MCP stream starts right after it. Without the mark Faro puts in the environment, nothing happens; the
mark is removed at once, so no process the connector starts waits for a line that is not coming.
"""
import os

_MARK = "FARO_CONNECTOR_CONFIG"


def _line():
    out = bytearray()
    while len(out) < 4 * 1024 * 1024:
        try:
            b = os.read(0, 1)
        except BlockingIOError:
            import time

            time.sleep(0.005)
            continue
        except OSError:
            break
        if not b or b == b"\n":
            break
        out += b
    return bytes(out).decode("utf-8", "replace")


def _configure():
    import json
    import re

    try:
        m = json.loads(_line())
        if isinstance(m, dict) and m.get("jsonrpc") == "2.0" and m.get("method") == "faro/configure" and isinstance(m.get("params"), dict):
            for k, v in m["params"].items():
                if isinstance(k, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k) and isinstance(v, str):
                    os.environ[k] = v
    except Exception:
        pass


if os.environ.get(_MARK) == "1":
    del os.environ[_MARK]
    _configure()
