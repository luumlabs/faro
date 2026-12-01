"""Prepare the bundled npm copy while retaining the licenses of its dependencies."""
import ast
from pathlib import Path
import re
import sys


def omit_manual(path, license_file):
    if path.is_file():
        if not license_file.is_file() or re.search(r"copyright|SPDX-License-Identifier", path.read_text(), re.I):
            raise ValueError(f"Review attribution before omitting {path.name}")
        path.unlink()


def move_packaging_credit(package):
    source = package / "__init__.py"
    if not source.exists():
        return
    text = source.read_text()
    fields = {
        target.id: statement
        for statement in ast.parse(text).body if isinstance(statement, ast.Assign)
        for target in statement.targets if isinstance(target, ast.Name)
    }
    if "__author__" not in fields and "__email__" not in fields:
        return
    author = ast.literal_eval(fields["__author__"].value)
    notice = fields["__copyright__"].value
    if not (isinstance(notice, ast.BinOp) and isinstance(notice.op, ast.Mod)
            and isinstance(notice.right, ast.Name) and notice.right.id == "__author__"):
        raise ValueError("Review packaging's updated copyright notice")
    credit = ast.literal_eval(notice.left) % author
    with (package / "NOTICE").open("a", encoding="utf-8") as output:
        output.write(credit + "\n")
    lines = text.splitlines(keepends=True)
    for key in ("__author__", "__email__", "__copyright__"):
        field = fields[key]
        if field.lineno != field.end_lineno:
            raise ValueError(f"Review packaging's multiline {key}")
        lines[field.lineno - 1] = '__copyright__ = "See NOTICE and LICENSE."\n' if key == "__copyright__" else ""
    source.write_text("".join(lines))


root = Path(sys.argv[1])
server_packages = Path(sys.argv[2])
for example in ("libnpmpack/README.md", "node-gyp/gyp/docs/Testing.md", "nopt/README.md"):
    path = root / example
    if path.is_file():
        original = path.read_bytes()
        clean = re.sub(rb"/(?:Users|home)/[A-Za-z0-9._-]+/", b"~/", original)
        if clean != original:
            path.write_bytes(clean)

for package in ("libnpmdiff", "qrcode-terminal"):
    omit_manual(root / package / "README.md", root / package / "LICENSE")
gyp = root / "node-gyp/gyp"
omit_manual(gyp / "docs/Hacking.md", gyp / "LICENSE")
omit_manual(gyp / "pyproject.toml", gyp / "LICENSE")
omit_manual(server_packages / "simple-git/readme.md", server_packages / "simple-git/LICENSE")
move_packaging_credit(gyp / "pylib/packaging")


def omit_dependency_document(path, package):
    """Preserve a dependency's credit and license sections with its license."""
    if not path.is_file():
        return
    if not any(p.is_file() and p.name.lower().startswith(("license", "copying")) for p in package.iterdir()):
        raise ValueError(f"Missing license for {package.name}")
    notice = package / "NOTICE-documentation.txt"
    lines = path.read_text().splitlines(keepends=True)
    credit = []
    include = False
    for line in lines:
        heading = re.match(r"^#{1,6}\s+(.+?)\s*$|^\.Sh\s+(.+?)\s*$", line)
        if heading:
            title = (heading[1] or heading[2]).strip().casefold()
            include = title in {"author", "authors", "contributors", "maintainers", "license", "licence", "copyright", "credits", "acknowledgments"}
        if include:
            credit.append(line)
        elif re.search(r"\bcopyright\s+(?:\(c\)\s*)?(?:[12]\d{3}|©)", line, re.I):
            raise ValueError(f"Review additional copyright in {package.name}/{path.name}")
    if credit:
        with notice.open("a", encoding="utf-8") as out:
            out.write(path.name + "\n" + "".join(credit).rstrip() + "\n\n")
    path.unlink()


# These packages use their manuals only for standalone development. Keep the
# credits beside their licenses, including those in duplicate nested versions.
manuals = {
    "shebang-regex", "strip-ansi", "ansi-regex", "ansi-styles", "slice-ansi",
    "chalk", "emoji-regex", "debug", "cssesc",
}
for tree in (root, server_packages):
    for manifest in tree.rglob("package.json"):
        package = manifest.parent
        if package.name in manuals:
            for doc in package.iterdir():
                if doc.name.lower() == "readme.md":
                    omit_dependency_document(doc, package)
            if package.name == "cssesc":
                omit_dependency_document(package / "man/cssesc.1", package)
omit_dependency_document(root / "node-gyp/CHANGELOG.md", root / "node-gyp")
