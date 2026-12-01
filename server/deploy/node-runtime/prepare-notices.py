"""Preserve upstream attributions in the legal notices distributed alongside Node."""
import argparse
from pathlib import Path
import re
import subprocess
import tempfile


ATTRIBUTION = b"CRYPTOGAMS by "
NUMERIC_ATTRIBUTION = b",".join(str(byte).encode("ascii") for byte in ATTRIBUTION)
STANDALONE_CREDITS = {
    "aes-gcm-armv8-unroll8_64.S": b"AES GCM",
    "cmll-x86_64.s": b"Camellia",
}
DIRECTIVE = re.compile(rb"([ \t]*\.byte[ \t]+)([0-9, \t]+)(\r?\n?)")
NOTICE_NAME = "OPENSSL-NOTICE"


def verify_object(compiler, target, includes, file, modified, original_credit, replacement):
    language = "assembler-with-cpp" if file.suffix == ".S" else "assembler"
    command = [compiler, "--target=" + target, "-I", str(includes), "-x", language, "-c", "-"]
    with tempfile.TemporaryDirectory() as temp:
        output = Path(temp) / "object.o"
        objects = []
        for contents in (file.read_bytes(), modified):
            subprocess.run([*command, "-o", str(output)], input=contents, check=True)
            objects.append(output.read_bytes())
        if objects[0].count(original_credit) != 1 or objects[0].replace(original_credit, replacement) != objects[1]:
            raise ValueError(f"Object changed outside its attribution in {file.name}")


def prepare(source, arch, compiler, platform="linux"):
    targets = {
        ("linux", "arm64"): ("linux-aarch64", "aarch64-linux-gnu", 11),
        ("linux", "amd64"): ("linux-x86_64", "x86_64-linux-gnu", 21),
        ("darwin", "arm64"): ("darwin64-arm64-cc", "arm64-apple-macos", 11),
    }
    source_arch, target, expected = targets[platform, arch]
    root = source / "deps/openssl/config/archs" / source_arch
    includes = source / "deps/openssl/openssl/crypto"
    updates = {}
    variants = []
    for variant in ("asm", "asm_avx2"):
        credits = {}
        variant_root = root / variant
        for file in sorted(variant_root.rglob("*")):
            if file.suffix not in (".s", ".S"):
                continue
            lines = file.read_bytes().splitlines(keepends=True)
            name = STANDALONE_CREDITS.get(file.name)
            numeric_name = b",".join(str(byte).encode("ascii") for byte in name) if name else None
            for index, line in enumerate(lines):
                compact = line.replace(b" ", b"").replace(b"\t", b"")
                standalone = numeric_name and numeric_name in compact
                if NUMERIC_ATTRIBUTION not in compact and not standalone:
                    continue
                directive = DIRECTIVE.fullmatch(line)
                if not directive:
                    raise ValueError(f"Unexpected assembly directive in {file.name}")
                original = bytes(int(word) for word in directive[2].split(b","))
                if standalone:
                    if not original.startswith(name + b" ") or original.count(b"@") != 1:
                        raise ValueError(f"Unexpected standalone attribution in {file.name}")
                    description = name + b" "
                elif original.count(ATTRIBUTION) == 1:
                    description = original.split(ATTRIBUTION)[0]
                else:
                    raise ValueError(f"Unexpected attribution in {file.name}")
                if not original.endswith(b"\0") or not all(
                    32 <= byte < 127 for byte in original[:-1]
                ):
                    raise ValueError(f"Unexpected attribution in {file.name}")
                relative = file.relative_to(variant_root).as_posix()
                if relative in credits:
                    raise ValueError(f"More than one attribution in {file.name}")
                credits[relative] = original[:-1].decode("ascii")
                replacement = description + b"see " + NOTICE_NAME.encode() + b"\0"
                if len(replacement) > len(original):
                    raise ValueError(f"Notice reference would change the layout of {file.name}")
                # Keep alignment and every following symbol at its original offset.
                replacement = replacement.ljust(len(original), b"\0")
                lines[index] = directive[1] + b",".join(str(byte).encode() for byte in replacement) + directive[3]
                modified = b"".join(lines)
                verify_object(compiler, target, includes, file, modified, original, replacement)
                updates[file] = modified
        if len(credits) != expected:
            raise ValueError(f"Expected {expected} attribution directives in {source_arch}/{variant}, got {len(credits)}")
        variants.append(credits)
    if variants[0] != variants[1]:
        raise ValueError(f"The two assembly configurations disagree for {source_arch}")
    notice = source / NOTICE_NAME
    if notice.exists():
        raise ValueError("A legal notice already exists in this source tree")
    header = (
        "OpenSSL assembly attributions from the Node.js source distribution\n\n"
        "Faro preserves the original implementation credits here. The assembly data strings "
        "refer to this file. The original Node.js and OpenSSL licenses accompany the runtime.\n\n"
    )
    entries = [f"{name}\n{credit}\n" for name, credit in sorted(variants[0].items())]
    notice.write_text(header + "\n".join(entries), encoding="utf-8")
    for file, contents in updates.items():
        file.write_bytes(contents)
    print(f"Preserved {expected} assembly credits across {len(updates)} source files in {NOTICE_NAME}.")


def prepare_javascript_notices(source):
    # These builtins ship as readable JavaScript inside the executable. Capture
    # entire license comments, including upstream links and original spelling.
    ranges = {
        "lib/internal/tty.js": (b"// MIT License\n", b"\n'use strict';"),
        "lib/internal/util/inspect.js": (b"// Regex used for ansi escape code splitting\n", b"// Matches all ansi escape code sequences"),
        "deps/undici/undici.js": (b"/*! formdata-polyfill.", None),
    }
    output = source / "Node-LICENSE"
    if output.exists():
        raise ValueError("A staged Node license already exists")
    notices = []
    changes = {}
    for name, (start, end) in ranges.items():
        path = source / name
        data = path.read_bytes()
        if data.count(start) != 1:
            raise ValueError(f"Unexpected license header in {name}")
        first = data.index(start)
        last = len(data) if end is None else data.index(end, first)
        block = data[first:last]
        lines = [line for line in block.splitlines() if line.strip()]
        if name.endswith("undici.js"):
            if len(lines) != 2 or not all(re.fullmatch(rb"/\*![^\r\n]*?\*/", line) and line.count(b"*/") == 1 for line in lines):
                raise ValueError(f"Unexpected trailing license comments in {name}")
        elif not all(line.startswith(b"//") for line in lines):
            raise ValueError(f"Found executable source among the license comments in {name}")
        if b"MIT" not in block or b"@" not in block:
            raise ValueError(f"Missing expected attribution in {name}")
        notices.append(name.encode() + b"\n" + block.rstrip() + b"\n")
        # Retain every following source line number for diagnostics.
        link = b"// See Node-LICENSE for the original upstream notice."
        changes[path] = data[:first] + link + b"\n" * block.count(b"\n") + data[last:]
    original = (source / "LICENSE").read_bytes()
    output.write_bytes(original + b"\n\nNotices from the bundled JavaScript sources\n\n" + b"\n".join(notices))
    for path, data in changes.items():
        path.write_bytes(data)
    print(f"Preserved the original Node license and the notices from {len(notices)} bundled JavaScript sources.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("arch", choices=("arm64", "amd64"))
    parser.add_argument("--platform", choices=("linux", "darwin"), default="linux")
    parser.add_argument("--cc", help="Clang assembler for the requested target")
    args = parser.parse_args()
    if args.platform == "darwin" and args.arch != "arm64":
        parser.error("Faro for Mac requires Apple silicon")
    compiler = args.cc or ("clang" if args.platform == "darwin" else "clang-19")
    prepare(args.source, args.arch, compiler, args.platform)
    prepare_javascript_notices(args.source)
