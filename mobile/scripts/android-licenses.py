#!/usr/bin/env python3
"""Package the licenses of the Java, Capacitor and Go libraries selected for this APK."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parents[2]
APACHE = ROOT / "mobile/licenses/cordova/LICENSE"
NATIVE_PACKAGES = ("android", "app", "browser", "haptics", "keyboard", "local-notifications", "status-bar")
LICENSE_ENTRY = re.compile(r"(?:^|/)(?:licen[sc]e|notice|patents|copying|copyright)(?:[-. _][^/]*)?$", re.I)


def licenses_for(component, poms, parents=()):
    if component in parents or component not in poms:
        raise ValueError("Missing or cyclic license metadata for " + component)
    doc = ET.parse(poms[component])
    licenses = [node.text or "" for node in doc.findall("{*}licenses/{*}license/{*}url")]
    if licenses:
        return licenses
    parent = doc.find("{*}parent")
    if parent is None:
        raise ValueError("Missing license declaration for " + component)
    key = ":".join(parent.findtext("{*}" + part, "") for part in ("groupId", "artifactId", "version"))
    return licenses_for(key, poms, (*parents, component))


def archive_notices(archive, component, texts):
    for name in archive.namelist():
        if LICENSE_ENTRY.search(name):
            data = archive.read(name).decode("utf-8-sig").replace("\r\n", "\n").strip()
            if data:
                texts.setdefault(data, set()).add(component)


def main():
    manifest, destination, *binaries = map(Path, sys.argv[1:])
    metadata = json.loads(manifest.read_text())
    if not binaries or not metadata["libraries"]:
        raise ValueError("Missing Android runtime artifacts")
    env = os.environ.copy()
    local_go = ROOT / ".toolchain/go/bin/go"
    if "FARO_GO" not in env and local_go.is_file():
        env["FARO_GO"] = str(local_go)
    args = ["node", "scripts/licenses.mjs", "--strict", "--out", str(destination)]
    for package in NATIVE_PACKAGES:
        args.extend(["--package", str(ROOT / "node_modules/@capacitor" / package)])
    for binary in binaries:
        args.extend(["--go", str(binary)])
    subprocess.run(args, cwd=ROOT, env=env, check=True)

    components = set()
    texts = {}
    for library in metadata["libraries"]:
        component = library["id"]
        urls = licenses_for(component, metadata["poms"])
        if not all(re.fullmatch(r"https?://(?:www\.)?apache\.org/licenses/LICENSE-2\.0(?:\.txt)?/?", url) for url in urls):
            raise ValueError("Review new Android license declarations for " + component)
        components.add(component)
        with zipfile.ZipFile(library["file"]) as archive:
            archive_notices(archive, component, texts)
            # An AAR can include additional license notices in its JARs.
            for name in archive.namelist():
                if name == "classes.jar" or (name.startswith("libs/") and name.endswith(".jar")):
                    with archive.open(name) as packed, zipfile.ZipFile(packed) as nested:
                        archive_notices(nested, component, texts)
        if component.startswith("org.apache.cordova:framework:"):
            if component != "org.apache.cordova:framework:14.0.1":
                raise ValueError("Review the Cordova Android NOTICE for " + component)
            notice = (ROOT / "mobile/licenses/cordova-android/NOTICE").read_text().strip()
            texts.setdefault(notice, set()).add(component)

    canonical = APACHE.read_text().strip()
    texts.pop(canonical, None)
    with destination.open("a", encoding="utf-8") as out:
        out.write("\n## Android runtime libraries\n\n")
        out.writelines("- " + name + "\n" for name in sorted(components))
        out.write("\n### Apache License, Version 2.0\n\n" + canonical + "\n")
        for text, owners in sorted(texts.items(), key=lambda item: sorted(item[1])):
            out.write("\n### " + ", ".join(sorted(owners)) + "\n\n" + text + "\n")


if __name__ == "__main__":
    main()
