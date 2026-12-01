#!/usr/bin/env python3
"""Package the free iPhone/iPad device build for personal signing."""
import argparse
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import zipfile


def package(app, output):
    info = plistlib.loads((app / "Info.plist").read_bytes())
    if (info.get("FaroDistribution") != "github" or info.get("FaroPush") not in ("NO", "") or
            info.get("FaroKeychainGroup") or set(info.get("UIDeviceFamily", [])) != {1, 2} or
            info.get("CFBundleSupportedPlatforms") != ["iPhoneOS"]):
        raise ValueError("Build the GitHub device app for iPhone and iPad without push entitlements.")
    executable = info["CFBundleExecutable"]
    if Path(executable).name != executable or not (app / executable).is_file():
        raise ValueError("Invalid app executable.")
    for name in ("LICENSE.md", "NOTICE.md", "TRADEMARKS.md", "THIRD_PARTY_NOTICES.md",
                 "THIRD_PARTY_LICENSES.md", "THIRD_PARTY_LICENSES-ios.md"):
        notice = app / "public" / name
        if not notice.is_file() or not notice.read_bytes().strip():
            raise ValueError(f"Missing license text in public/{name}. Sync the interface and run ios-licenses.sh before building.")
    for f in app.rglob("*"):
        if f.is_symlink() or f.name in {"_CodeSignature", "PlugIns", ".DS_Store"} or f.suffix.lower() in {
                ".mobileprovision", ".appex", ".p8", ".p12", ".xcconfig", ".dsym"}:
            raise ValueError("The community build must contain only unsigned app resources.")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        stage = Path(scratch)
        bundle = stage / "Payload/Faro.app"
        shutil.copytree(app, bundle)
        for item in bundle.rglob("*"):
            if not item.is_file():
                continue
            with item.open("rb") as reader:
                magic = reader.read(4)
            if magic in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"):
                # A plain Xcode device build can retain debug symbols with the build machine's home path.
                subprocess.run(["xcrun", "strip", "-S", "-x", item], check=True)
            data = item.read_bytes()
            if os.fsencode(Path.home()) + b"/" in data or os.fsencode(app.resolve()) in data:
                raise ValueError(f"Local build path in {item.relative_to(bundle)}")
        architectures = subprocess.check_output(["xcrun", "lipo", "-archs", bundle / executable], text=True)
        if architectures.split() != ["arm64"]:
            raise ValueError("Expected the arm64 iOS executable.")
        ipa = stage / "Faro.ipa"
        subprocess.run(["ditto", "-c", "-k", "--norsrc", "--keepParent", stage / "Payload", ipa], check=True)
        with zipfile.ZipFile(ipa) as archive:
            if archive.testzip() is not None or any(not n.startswith("Payload/") for n in archive.namelist()):
                raise ValueError("Invalid IPA contents.")
        os.replace(ipa, output)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("app", type=Path, help="unsigned Release-iphoneos/App.app")
    cli.add_argument("output", type=Path, help="output IPA to sign with your own Apple account")
    args = cli.parse_args()
    try:
        package(args.app, args.output)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        cli.exit(1, f"{error}\n")
