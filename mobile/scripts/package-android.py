#!/usr/bin/env python3
"""Prepare a signed universal APK and its download notes for a GitHub release."""
import argparse
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile


@dataclass(frozen=True)
class Release:
    version: str
    code: int
    certificate: str


def inspect(apk, sdk, *, universal):
    def run(tool, *args):
        result = subprocess.run([sdk / tool, *args], capture_output=True, text=True,
                                env={**os.environ, "LC_ALL": "C"})
        if result.returncode:
            raise ValueError(f"{tool} rejected {apk.name}: {result.stderr.strip() or result.stdout.strip()}")
        return result.stdout

    signature = run("apksigner", "verify", "--print-certs", apk)
    signers = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})$", signature, re.M)
    if len(signers) != 1:
        raise ValueError("Expected one verified APK signing certificate.")
    if re.search(r"^Signer #\d+ certificate DN:.*\bCN=Android Debug(?:,|$)", signature, re.M | re.I):
        raise ValueError("Select the release signing identity instead of the Android debug certificate.")
    badging = run("aapt", "dump", "badging", apk)
    package = re.search(r"^package: name='([^']+)' versionCode='(\d+)' versionName='([^'\n]+)'", badging, re.M)
    if not package or package[1] != "com.faro.mobile" or "application-debuggable" in badging.splitlines():
        raise ValueError("Expected the release application com.faro.mobile.")
    # Version names are included in download notes. Use the same semver as mobile/package.json.
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?", package[3]):
        raise ValueError("Expected a project version in the APK manifest.")
    if universal:
        run("zipalign", "-c", "-P", "16", "4", apk)
        with zipfile.ZipFile(apk) as archive:
            entries = archive.namelist()
            for name in ("LICENSE.md", "NOTICE.md", "TRADEMARKS.md", "THIRD_PARTY_NOTICES.md",
                         "THIRD_PARTY_LICENSES.md", "THIRD_PARTY_LICENSES-android.md"):
                path = "assets/public/" + name
                if entries.count(path) != 1 or not archive.read(path).strip():
                    raise ValueError(f"The release APK must contain one nonempty {name}.")
            for abi in ("arm64-v8a", "armeabi-v7a", "x86_64"):
                if f"lib/{abi}/libfaronet.so" not in entries:
                    raise ValueError(f"The release APK is missing the Faro transport for {abi}.")
    return Release(package[3], int(package[2]), signers[0].lower())


def prepare(apk, output, sdk, previous, first_certificate):
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".faro-apk-", dir=output.parent) as temporary:
        stage = Path(temporary) / "release"
        stage.mkdir()
        candidate = stage / "Faro-Android.apk"
        shutil.copyfile(apk, candidate)
        current = inspect(candidate, sdk, universal=True)
        if previous:
            last = inspect(previous, sdk, universal=False)
            if current.certificate != last.certificate:
                raise ValueError("The signing certificate differs from the previous release.")
            if current.code <= last.code:
                raise ValueError(f"The version code must increase (previous {last.code}, candidate {current.code}).")
        else:
            fingerprint = first_certificate.replace(":", "").lower()
            if not re.fullmatch(r"[0-9a-f]{64}", fingerprint) or fingerprint != current.certificate:
                raise ValueError("The APK does not match the release certificate fingerprint supplied for the first release.")
        with candidate.open("rb") as stream:
            checksum = sha256_stream(stream)
        (stage / "SHA256SUMS").write_text(f"{checksum}  {candidate.name}\n", encoding="utf-8")
        notes = f"""# Faro para Android · {current.version} ({current.code})

Necesitas una base Faro propia, encendida y accesible. Instala Faro en un Mac con Apple silicon o Faro Server en un PC o servidor Linux. Descarga **Faro-Android.apk**, instálalo y escanea el código de tu base. Esta edición de Android es gratuita por tiempo indefinido y se distribuye en GitHub.

Para actualizar, instala el nuevo APK sobre el anterior. Conserva la instalación para mantener el emparejamiento y las claves del teléfono. Tus conversaciones viven en la base.

## English

You need your own Faro base, running and reachable. Install Faro on an Apple silicon Mac or Faro Server on a Linux PC or server. Download **Faro-Android.apk**, install it and scan your base's pairing code. This Android edition is free indefinitely and distributed on GitHub.

To update, install the new APK over the previous one. Keep the existing installation to retain the phone's pairing and keys. Your conversations live on the base.

**APK SHA-256** `{checksum}`

**Signing certificate SHA-256** `{current.certificate}`
"""
        (stage / "RELEASE.md").write_text(notes, encoding="utf-8")
        if output.exists():
            raise ValueError(f"Choose a new output directory: {output}")
        stage.rename(output)
    print(f"Prepared Faro Android {current.version} ({current.code}) in {output}")


def sha256_stream(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("output", type=Path, help="new directory for the GitHub assets and release notes")
    lineage = parser.add_mutually_exclusive_group(required=True)
    lineage.add_argument("--previous", type=Path, help="APK from the previous published Android release")
    lineage.add_argument("--first-certificate", help="SHA-256 fingerprint of the maintainer's public signing certificate")
    args = parser.parse_args()
    if not os.environ.get("ANDROID_HOME"):
        parser.error("Set ANDROID_HOME to the Android SDK directory.")
    try:
        prepare(args.apk, args.output, Path(os.environ["ANDROID_HOME"]) / "build-tools/36.0.0",
                args.previous, args.first_certificate)
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        parser.exit(1, f"{error}\n")
