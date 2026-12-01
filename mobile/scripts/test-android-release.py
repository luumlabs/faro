#!/usr/bin/env python3
"""Exercise GitHub release staging and, optionally, upgrade a fresh emulator installation."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
import zipfile


def run(*args, failure=None, env=None):
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    if failure is None and result.returncode == 0:
        return result.stdout.strip()
    if failure is not None and result.returncode and failure in result.stdout:
        return result.stdout.strip()
    raise RuntimeError(f"{Path(args[0]).name}: {result.stdout.strip()}")


def make_key(directory, name, env):
    key = directory / (name + ".p12")
    tool = Path(os.environ["JAVA_HOME"]) / "bin/keytool"
    run(tool, "-genkeypair", "-keyalg", "RSA", "-keysize", "2048", "-validity", "2", "-alias", "fixture",
        "-dname", f"CN=Faro {name} QA", "-storetype", "PKCS12", "-keystore", key,
        "-storepass:env", "FARO_QA_KEY_PASS", env=env)
    cert = subprocess.check_output([tool, "-exportcert", "-keystore", key, "-alias", "fixture",
                                    "-storepass:env", "FARO_QA_KEY_PASS"], env=env)
    return key, hashlib.sha256(cert).hexdigest()


def test_android(adb, old, new, other, old_code, new_code):
    package = "com.faro.mobile"
    if run(*adb, "shell", "getprop", "ro.kernel.qemu") != "1":
        raise ValueError("Select a disposable Android emulator.")
    installed = run(*adb, "shell", "pm", "list", "packages", package).splitlines()
    if "package:" + package in installed:
        raise ValueError("The release app is already installed. Select a fresh test emulator.")

    def verify(expected_code):
        info = run(*adb, "shell", "dumpsys", "package", package)
        if not re.search(rf"\bversionCode={expected_code}\b", info) or "android.permission.CAMERA: granted=true" not in info:
            raise RuntimeError("Installed version or the previously granted camera permission changed unexpectedly.")
        packages = run(*adb, "shell", "pm", "list", "packages", "-U", package)
        return re.search(rf"^package:{re.escape(package)} uid:(\d+)$", packages, re.M)[1]

    run(*adb, "install", old)
    try:
        run(*adb, "shell", "pm", "grant", package, "android.permission.CAMERA")
        uid = verify(old_code)
        run(*adb, "install", "-r", other, failure="INSTALL_FAILED_UPDATE_INCOMPATIBLE")
        if verify(old_code) != uid:
            raise RuntimeError("The rejected update changed the existing installation.")
        run(*adb, "install", "-r", new)
        run(*adb, "install", "-r", old, failure="INSTALL_FAILED_VERSION_DOWNGRADE")
        if verify(new_code) != uid:
            raise RuntimeError("The package identity changed after the update.")
        launch = run(*adb, "shell", "am", "start", "-W", "-n", package + "/.MainActivity")
        if "Status: ok" not in launch:
            raise RuntimeError("The updated release did not open.")
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            raw = run(*adb, "exec-out", "uiautomator", "dump", "/dev/tty")
            start, end = raw.find("<?xml"), raw.find("</hierarchy>")
            if start >= 0 and end >= 0:
                nodes = ET.fromstring(raw[start:end + len("</hierarchy>")]).iter("node")
                content = " ".join(n.get("text", "") + " " + n.get("content-desc", "") for n in nodes if n.get("package") == package)
                if all(word in content for word in ("Mac", "Linux", "faro-server pair")):
                    break
            time.sleep(0.5)
        else:
            raise RuntimeError("Release onboarding did not explain the base requirement and the pairing command.")
        print("PASS Android retained the UID and camera permission, rejected a foreign signer and downgrade, and displayed the Mac/Linux pairing instructions.")
    finally:
        run(*adb, "uninstall", package)


def test(args, directory):
    sdk = Path(os.environ["ANDROID_HOME"])
    build_tools = sdk / "build-tools/36.0.0"
    package = Path(__file__).with_name("package-android.py")
    env = {**os.environ, "FARO_QA_KEY_PASS": secrets.token_hex(24)}
    key, fingerprint = make_key(directory, "first", env)
    other_key, other_fingerprint = make_key(directory, "other", env)

    def sign(source, name, identity):
        target = directory / name
        run(build_tools / "apksigner", "sign", "--ks", identity, "--ks-pass", "env:FARO_QA_KEY_PASS",
            "--v4-signing-enabled", "false", "--out", target, source, env=env)
        return target

    # A valid signature and a universal APK are insufficient when the native notices were omitted.
    missing = directory / "missing-notices.apk"
    notice = "assets/public/THIRD_PARTY_LICENSES-android.md"
    with zipfile.ZipFile(args.candidate) as source, zipfile.ZipFile(missing, "w") as target:
        if notice not in source.namelist():
            raise RuntimeError("Native notices missing from the candidate build.")
        for entry in source.infolist():
            if entry.filename != notice:
                with source.open(entry) as reader, target.open(entry, "w") as writer:
                    shutil.copyfileobj(reader, writer)
    aligned = directory / "missing-aligned.apk"
    run(build_tools / "zipalign", "-P", "16", "4", missing, aligned)
    incomplete = sign(aligned, "missing-signed.apk", key)
    rejected = directory / "incomplete-release"
    run(sys.executable, package, incomplete, rejected, "--first-certificate", fingerprint,
        failure="must contain one nonempty THIRD_PARTY_LICENSES-android.md")
    if rejected.exists():
        raise RuntimeError("The package without native notices left a release directory.")

    old = sign(args.previous, "old.apk", key)
    new = sign(args.candidate, "new.apk", key)
    other = sign(args.candidate, "other.apk", other_key)
    first = directory / "first"
    update = directory / "update"
    run(sys.executable, package, old, first, "--first-certificate", fingerprint)
    run(sys.executable, package, new, update, "--previous", first / "Faro-Android.apk")
    for stage, signed in ((first, old), (update, new)):
        checksum = hashlib.sha256(signed.read_bytes()).hexdigest()
        if (stage / "SHA256SUMS").read_text() != f"{checksum}  Faro-Android.apk\n" or fingerprint not in (stage / "RELEASE.md").read_text():
            raise RuntimeError("Download checksum or signing identity differs from the test release.")
        if hashlib.sha256((stage / "Faro-Android.apk").read_bytes()).hexdigest() != checksum:
            raise RuntimeError("Staging changed the signed APK.")
    rejected = directory / "rejected"
    for apk, option, reference, error in (
        (new, "--first-certificate", other_fingerprint, "fingerprint"),
        (other, "--previous", old, "certificate differs"),
        (new, "--previous", new, "must increase"),
        (old, "--previous", new, "must increase"),
        (args.candidate, "--previous", old, "apksigner rejected"),
    ):
        run(sys.executable, package, apk, rejected, option, reference, failure=error)
        if rejected.exists():
            raise RuntimeError("A rejected APK left a release directory.")
    if args.debug_apk:
        debug = sign(args.debug_apk, "debug-qa-signed.apk", key)
        run(sys.executable, package, debug, rejected, "--previous", old, failure="Expected the release application")
        if rejected.exists():
            raise RuntimeError("Staging accepted the debug application ID.")
    print("PASS first release, native notices, signed update, checksums, wrong certificate, duplicate, downgrade and unsigned APK.")
    if args.serial:
        def code(apk):
            return re.search(r"^package: .*?versionCode='(\d+)'", run(build_tools / "aapt", "dump", "badging", apk), re.M)[1]
        adb = [sdk / "platform-tools/adb", "-P", str(args.adb_port), "-s", args.serial]
        test_android(adb, first / "Faro-Android.apk", update / "Faro-Android.apk", other, code(old), code(new))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous", type=Path, help="unsigned baseline release APK")
    parser.add_argument("candidate", type=Path, help="unsigned release APK with a higher versionCode")
    parser.add_argument("--debug-apk", type=Path, help="also verify that the debug application cannot be staged")
    parser.add_argument("--serial", help="also verify installation on a disposable emulator without the release app")
    parser.add_argument("--adb-port", type=int, default=5037)
    args = parser.parse_args()
    if args.serial and not re.fullmatch(r"emulator-[0-9]+", args.serial):
        parser.error("Pass a disposable emulator serial.")
    with tempfile.TemporaryDirectory(prefix="faro-android-release-") as temporary:
        test(args, Path(temporary))
