#!/usr/bin/env python3
"""Collect notices for the pinned Cua Driver without running Cargo or any downloaded code.

Explicit network access: python3 native/cua/licenses.py --cache /tmp/cua-licenses --download
An offline regeneration uses the same command without --download. The conservative inventory covers every registry
package in the release workspace's Cargo.lock, including development and other-platform packages; it does not claim
that every listed crate is linked into Faro's arm64 binary. Archive checksums are those of that exact lockfile.
"""
import argparse
import concurrent.futures
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
import threading
import urllib.request

COMMIT = "630d27859141de96a74e2b3d986f77a536a6e348"
LOCK_SHA256 = "66c7b2960000d94a8550f53e6e8cf3c5a2180512f5e20f399ba935ca60728301"
BASE = "https://raw.githubusercontent.com/trycua/cua/" + COMMIT + "/libs/cua-driver/rust/"
HERE = Path(__file__).resolve().parent


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": "Faro license inventory (github.com/luumlabs/faro)"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def generate(cache, download):
    cache.mkdir(parents=True, exist_ok=True)
    def source(name):
        path = cache / name
        if download:
            path.write_bytes(fetch(BASE + name))
        return path.read_bytes()
    lock = source("Cargo.lock")
    if hashlib.sha256(lock).hexdigest() != LOCK_SHA256:
        raise ValueError("Cargo.lock does not match the pinned Cua Driver source")
    upstream = source("THIRD_PARTY_NOTICES.md").decode("utf8")
    packages = []
    for block in lock.decode("utf8").split("[[package]]")[1:]:
        fields = dict(re.findall(r'^(name|version|source|checksum) = "([^"]+)"$', block, re.M))
        if "source" not in fields:
            continue  # The workspace itself is covered by Cua's MIT license and its upstream notices below.
        if fields["source"] != "registry+https://github.com/rust-lang/crates.io-index":
            raise ValueError("unreviewed package source: " + fields["source"])
        packages.append(fields)
    trees = {}
    tree_lock = threading.Lock()

    def repository_licenses(repository, revision):
        match = re.fullmatch(r"https://github.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(?:/.*)?", repository)
        if not match or not re.fullmatch(r"[0-9a-f]{40}", revision):
            raise ValueError("no pinned GitHub source for missing license: " + repository)
        repo = match.group(1).removesuffix(".git")
        key = repo + "/" + revision
        with tree_lock:
            if key not in trees:
                data = json.loads(fetch("https://api.github.com/repos/" + repo + "/git/trees/" + revision + "?recursive=1"))
                if data.get("truncated"):
                    raise ValueError("truncated license source tree: " + key)
                trees[key] = [item["path"] for item in data["tree"] if item["type"] == "blob" and
                              (re.fullmatch(r"(?:licen[cs]e|copying|notice|copyright|unlicense)(?:[._-].*)?", item["path"], re.I)
                               or item["path"].lower().startswith(("licenses/", "license/")))]
        return {"https://raw.githubusercontent.com/" + key + "/" + name:
                fetch("https://raw.githubusercontent.com/" + key + "/" + name).decode("utf8").strip()
                for name in trees[key]}

    def collect(pkg):
        name, version, checksum = pkg["name"], pkg["version"], pkg["checksum"]
        cached = cache / (name + "-" + version + "-" + checksum + ".json")
        if cached.exists():
            record = json.loads(cached.read_text())
            if (record["name"], record["version"], record["sha256"]) != (name, version, checksum):
                raise ValueError("cached package does not match Cargo.lock: " + name)
            if record["texts"]:
                return record
        if not download:
            raise ValueError("not cached: " + name + " " + version)
        url = "https://static.crates.io/crates/{0}/{0}-{1}.crate".format(name, version)
        archive = fetch(url)
        if hashlib.sha256(archive).hexdigest() != checksum:
            raise ValueError("archive checksum mismatch: " + name + " " + version)
        texts = {}
        manifest = ""
        original_manifest = b""
        vcs = {}
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            for member in tar.getmembers():
                if not member.isfile():
                    continue
                path = PurePosixPath(member.name)
                if path.parts[0] != name + "-" + version:
                    raise ValueError("unexpected archive root: " + member.name)
                if len(path.parts) == 2 and path.name == "Cargo.toml":
                    manifest = tar.extractfile(member).read().decode("utf8")
                if len(path.parts) == 2 and path.name == "Cargo.toml.orig":
                    original_manifest = tar.extractfile(member).read()
                if len(path.parts) == 2 and path.name == ".cargo_vcs_info.json":
                    vcs = json.loads(tar.extractfile(member).read())
                if re.match(r"^(licen[cs]e|copying|notice|copyright|unlicense|authors)([._-].*|$)", path.name, re.I):
                    texts[str(PurePosixPath(*path.parts[1:]))] = tar.extractfile(member).read().decode("utf8", errors="replace").strip()
        expr = re.search(r'^license = "([^"]+)"$', manifest, re.M)
        if not texts:
            repository = re.search(r'^repository = "([^"]+)"$', manifest, re.M)
            if repository:
                revision = vcs.get("git", {}).get("sha1", "")
                # These 2017 archives predate Cargo's VCS metadata. Their original manifests match this source
                # commit byte for byte; keep that check instead of taking a current branch's license on trust.
                if not revision and version == "0.4.0" and name in ("winapi-i686-pc-windows-gnu", "winapi-x86_64-pc-windows-gnu"):
                    revision = "9497609ef44cc9bcd16cd2411c0ee6ccaf5483aa"
                    sub = "i686" if "i686" in name else "x86_64"
                    original_url = "https://raw.githubusercontent.com/retep998/winapi-rs/" + revision + "/" + sub + "/Cargo.toml"
                    if not original_manifest or fetch(original_url) != original_manifest:
                        raise ValueError("legacy manifest does not match its source: " + name)
                texts = repository_licenses(repository.group(1), revision)
        record = {"name": name, "version": version, "archive": url, "sha256": checksum,
                  "license": expr.group(1) if expr else "see license files", "texts": texts}
        cached.write_text(json.dumps(record, ensure_ascii=False, sort_keys=True))
        return record

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        records = list(pool.map(collect, packages))
    records.sort(key=lambda item: (item["name"], item["version"]))
    missing = [item["name"] + " " + item["version"] for item in records if not item["texts"]]
    if missing:
        raise ValueError("license texts absent from published archives: " + ", ".join(missing))
    intro = ("Third-party notices — Cua Driver 0.47.10\n\n"
             "Source tag: cua-driver-rs-v0.47.10\nSource commit: " + COMMIT + "\n"
             "Cargo.lock: " + BASE + "Cargo.lock\n"
             "Cargo.lock SHA-256: " + hashlib.sha256(lock).hexdigest() + "\n\n"
             "Generated by native/cua/licenses.py from checksum-verified crates.io archives.\n"
             "This conservative inventory includes ALL registry packages in that workspace lockfile, including\n"
             "development dependencies and other platforms. It is not a list of crates proved to be linked\n"
             "into the arm64 executable. Cua's own license is in LICENSE-cua-driver.md.\n\n"
             "Upstream notices (verbatim, from the same source commit):\n\n" + upstream.strip() + "\n\n"
             "Registry package inventory (name, version, declared license, archive SHA-256):\n\n")
    groups = {}
    for record in records:
        intro += "{name} {version} | {license} | {sha256}\n".format(**record)
        for name, text in sorted(record["texts"].items()):
            groups.setdefault(text, []).append(record["name"] + " " + record["version"] + " / " + name)
    for text, owners in sorted(groups.items(), key=lambda item: item[1][0]):
        intro += "\n" + "=" * 78 + "\n" + "\n".join(owners) + "\n" + "=" * 78 + "\n\n" + text + "\n"
    target = HERE / "THIRD_PARTY-cua-driver.txt"
    target.write_text(intro)
    print(str(len(records)) + " pinned registry packages; " + str(len(groups)) + " distinct license/notice texts; " + str(target.stat().st_size) + " bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--download", action="store_true", help="allow reading the pinned public sources and crate archives")
    opts = parser.parse_args()
    generate(opts.cache, opts.download)
