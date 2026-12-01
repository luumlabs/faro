#!/usr/bin/env python3
"""Restore the Faro tunnel module locks from its direct dependencies for a community source build."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def prepare(module, go, verify):
    sums = {}
    for line in (module / "module.sha256").read_text().splitlines():
        digest, name = line.split()
        if name in sums or name not in {"go.mod", "go.sum"} or len(bytes.fromhex(digest)) != 32:
            raise ValueError("Invalid tunnel lock manifest.")
        sums[name] = digest
    if set(sums) != {"go.mod", "go.sum"}:
        raise ValueError("Both tunnel lock files must be pinned.")

    def matches(file):
        return hashlib.sha256(file.read_bytes()).hexdigest() == sums[file.name]

    missing = []
    for name in sums:
        target = module / name
        if target.is_symlink() or target.exists() and (not target.is_file() or not matches(target)):
            raise ValueError(f"{name} differs from the reviewed lock. Preserve your changes before restoring it.")
        if not target.exists():
            missing.append(name)
    if not missing and not verify:
        return

    with tempfile.TemporaryDirectory(dir=module.parent) as temporary:
        stage = Path(temporary) / "tsnet"
        shutil.copytree(module, stage, ignore=shutil.ignore_patterns("bin", "go.mod", "go.sum", "__pycache__"))
        shutil.copyfile(module / "module.seed", stage / "go.mod")
        subprocess.run([go, "mod", "tidy"], cwd=stage, check=True,
                       env={**os.environ, "GOWORK": "off", "GOTOOLCHAIN": "local"})
        for name in sums:
            if not matches(stage / name):
                raise ValueError(f"Go produced a different {name}. Check the Go version and the dependency pins.")
        for name in missing:
            try:
                os.link(stage / name, module / name)
            except FileExistsError:
                if (module / name).is_symlink() or not matches(module / name):
                    raise ValueError(f"{name} changed during dependency preparation.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--go", default=os.environ.get("FARO_GO", "go"))
    parser.add_argument("--verify", action="store_true", help="recompute the pins even when both lock files exist")
    args = parser.parse_args()
    try:
        go = shutil.which(args.go)
        if not go:
            raise ValueError("Install the Go toolchain or pass its executable with --go.")
        prepare(Path(__file__).resolve().parent, str(Path(go).resolve()), args.verify)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
