#!/usr/bin/env python3
"""Build the pinned Apple silicon Cua Driver and keep its assembly credits in a notice."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile


COMMIT = "630d27859141de96a74e2b3d986f77a536a6e348"
SOURCE_TAR_SHA256 = "3315b8befb1a4721e74b0ca4f1437596701a9637b7e6b93568e4c4027f9fc5ee"
LOCK_SHA256 = "66c7b2960000d94a8550f53e6e8cf3c5a2180512f5e20f399ba935ca60728301"
RING_SHA256 = "a4689e6c2294d81e88dc6261c768b63bc4fcdb852be6d1352498b114f61383b7"
RING = "ring-0.17.14"
RUST = "1.97.1"
NOTICE = "CUA-CRYPTO-NOTICE"
SOURCES = ("libs/cua-driver/rust", "libs/cua", "libs/images/sandbox-images.json")
ASSEMBLY = {
    "armv8-mont-ios64.S", "chacha-armv8-ios64.S", "ghash-neon-armv8-ios64.S",
    "ghashv8-armx-ios64.S", "p256-armv8-asm-ios64.S", "sha256-armv8-ios64.S", "sha512-armv8-ios64.S",
}


def check_digest(path, expected):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(f"Unexpected SHA-256 for {path.name}")


def assembly_notices(ring, work):
    notices = {}
    for source in sorted((ring / "pregenerated").glob("*-ios64.S")):
        original = source.read_bytes()
        lines = original.splitlines(keepends=True)
        for index, line in enumerate(lines):
            directive = re.fullmatch(rb"([ \t]*\.byte[ \t]+)([0-9, \t]+)(\r?\n)?", line)
            if not directive:
                continue
            data = bytes(int(n) for n in directive[2].split(b","))
            if b"@" not in data:
                continue
            reference = ("See " + NOTICE).encode("ascii") + b"\0"
            if (source.name not in ASSEMBLY or source.name in notices or len(data) < len(reference)
                    or not data.endswith(b"\0") or not all(32 <= c < 127 for c in data[:-1])):
                raise ValueError(f"Unexpected assembly credit in {source.name}")
            reference = reference.ljust(len(data), b"\0")
            lines[index] = directive[1] + b",".join(str(c).encode() for c in reference) + (directive[3] or b"")
            modified = b"".join(lines)
            objects = []
            for contents in (original, modified):
                obj = work / "check.o"
                subprocess.run(["xcrun", "clang", "-arch", "arm64", "-I", ring / "include",
                                "-I", ring / "pregenerated", "-x", "assembler-with-cpp", "-c", "-", "-o", obj],
                               input=contents, check=True)
                objects.append(obj.read_bytes())
            if objects[0].count(data) != 1 or objects[0].replace(data, reference) != objects[1]:
                raise ValueError(f"Compiled object changed outside its credit in {source.name}")
            notices[source.name] = data[:-1].decode("ascii")
            source.write_bytes(modified)
    if set(notices) != ASSEMBLY:
        raise ValueError("Incomplete assembly attribution inventory")
    header = "Original assembly implementation credits from ring 0.17.14, as included in Cua Driver 0.47.10.\n\n"
    return header + "\n\n".join(name + "\n" + text for name, text in sorted(notices.items())) + "\n"


def build(repo, destination, work, stage):
    source_tar = work / "source.tar"
    with source_tar.open("wb") as output:
        subprocess.run(["git", "-C", repo, "--no-replace-objects", "archive", "--format=tar", COMMIT, *SOURCES],
                       stdout=output, check=True)
    check_digest(source_tar, SOURCE_TAR_SHA256)
    subprocess.run(["tar", "-xf", source_tar, "-C", work], check=True)
    project = work / "libs/cua-driver/rust"
    lock = project / "Cargo.lock"
    check_digest(lock, LOCK_SHA256)
    original_lock = lock.read_text()
    cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
    env = dict(os.environ, CARGO_HOME=str(cargo_home), CARGO_TARGET_DIR=str(work / "target"),
               CARGO_INCREMENTAL="0", RUSTFLAGS=f"--remap-path-prefix={work}=/build --remap-path-prefix={cargo_home}=/cargo",
               CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_STRIP="none")
    # Xcode needs intact proc-macro dylibs on the build host. The shipping executable keeps upstream's strip setting.
    def cargo(*args, **kwargs):
        return subprocess.run(["cargo", *args], cwd=project, env=env, check=True, **kwargs)
    cargo("fetch", "--locked")
    archives = list((cargo_home / "registry/cache").glob(f"*/{RING}.crate"))
    if len(archives) != 1:
        raise ValueError(f"Expected one cached archive for {RING}")
    check_digest(archives[0], RING_SHA256)
    subprocess.run(["tar", "-xf", archives[0], "-C", work], check=True)
    ring = work / RING
    (stage / NOTICE).write_text(assembly_notices(ring, work), encoding="utf-8")
    patch = "patch.crates-io.ring.path=" + json.dumps(str(ring))
    cargo("metadata", "--offline", "--format-version", "1", "--config", patch, stdout=subprocess.DEVNULL)
    registry_source = (f'name = "ring"\nversion = "0.17.14"\n'
                       f'source = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "{RING_SHA256}"\n')
    local_source = 'name = "ring"\nversion = "0.17.14"\n'
    if original_lock.count(registry_source) != 1 or lock.read_text() != original_lock.replace(registry_source, local_source):
        raise ValueError("Dependency graph changed beyond the verified local ring source")
    cargo("build", "--offline", "--locked", "--release", "-p", "cua-driver", "--config", patch)
    driver = stage / "cua-driver"
    shutil.copy2(work / "target/release/cua-driver", driver)
    subprocess.run(["codesign", "--verify", "--strict", driver], check=True)
    quiet = dict(env, CUA_HOME=str(work / "cua-home"), CUA_DRIVER_RS_TELEMETRY_ENABLED="0", CUA_DRIVER_RS_UPDATE_CHECK="0")
    if subprocess.check_output([driver, "--version"], env=quiet).strip() != b"cua-driver 0.47.10":
        raise ValueError("Unexpected Cua Driver version")
    stage.rename(destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("upstream", type=Path, help="Git repository containing the pinned trycua/cua commit")
    parser.add_argument("destination", type=Path, help="new directory for the driver and notice")
    args = parser.parse_args()
    destination = args.destination.absolute()
    if destination.exists() or destination.is_symlink():
        parser.error("the destination already exists")
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        parser.error("this build targets Apple silicon")
    for tool in ("rustc", "cargo"):
        if subprocess.check_output([tool, "--version"], text=True).split()[1] != RUST:
            parser.error(f"upstream requires {tool} {RUST}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory(dir=destination.parent) as out:
        stage = Path(out) / "runtime"
        stage.mkdir()
        build(args.upstream.resolve(), destination, Path(tmp).resolve(), stage)


if __name__ == "__main__":
    main()
