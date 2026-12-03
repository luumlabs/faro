"""Regenerate the public, human-readable Swift excerpts. No network unless --verify-published.

git clone --depth 1 --branch swift-6.4-fcs https://github.com/swiftlang/swift-book.git /tmp/swift-book
python3 server/scripts/generate-swift-local.py /tmp/swift-book --check --verify-published
Requires Swift-DocC (on macOS, Xcode supplies xcrun docc). Changing release requires reviewing
its license, official edition route, selected chapters, and the plain JSON diff.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from urllib.request import urlopen

REVISION = "0e8aa8c0fb7651714aaafa2c63a974d25244133e"
BASE = "https://docs.swift.org/6.4"
MODULE = "documentation/the-swift-programming-language"
BOOK = "The Swift Programming Language (6.4)"
CHAPTERS = ("concurrency", "generics", "protocols", "closures", "extensions", "errorhandling",
            "automaticreferencecounting", "memorysafety", "optionalchaining")
DEST = Path(__file__).resolve().parents[1] / "src/tools/data/swift-book-6.4.json"
MAX_TEXT = 2300
# Retain introductory technical prose. End before the book's illustrative records of individual people.
SHORTER_INTRO = {
    "Subscripts": 1,
    "Conflicting-Access-to-self-in-Methods": 2,
    "Accessing-Properties-Through-Optional-Chaining": 2,
    "Accessing-Subscripts-Through-Optional-Chaining": 2,
    "Accessing-Subscripts-of-Optional-Type": 1,
}

def inline(nodes, refs):
    parts = []
    for node in nodes:
        kind = node.get("type")
        if kind == "text":
            parts.append(node["text"])
        elif kind == "codeVoice":
            parts.append(node["code"])
        elif kind == "reference":
            ref = refs.get(node["identifier"], {})
            parts.append(node.get("overridingTitle") or ref.get("title", ""))
        else:
            parts.append(inline(node.get("inlineContent", []), refs))
    return "".join(parts)

def paragraphs(blocks, refs):
    for block in blocks:
        kind = block.get("type")
        if kind == "paragraph":
            yield " ".join(inline(block.get("inlineContent", []), refs).split())
        elif kind == "aside":
            yield from paragraphs(block.get("content", []), refs)
        elif kind in ("orderedList", "unorderedList"):
            for item in block["items"]:
                yield from paragraphs(item["content"], refs)

def chapter(doc, slug):
    identity = doc["identifier"]["url"].lower()
    if identity != "doc://org.swift.tspl/" + MODULE + "/" + slug:
        raise ValueError("Unrecognized chapter " + slug)
    sections = []
    section = None
    for part in doc["primaryContentSections"]:
        for block in part.get("content", []):
            if block.get("type") == "heading":
                anchor = block.get("anchor", "")
                if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,159}", anchor):
                    section = None
                    continue
                section = {"heading": block["text"], "anchor": anchor, "text": ""}
                sections.append(section)
                paragraph_count = 0
            elif section is not None:
                for p in paragraphs([block], doc.get("references", {})):
                    if not p or paragraph_count >= SHORTER_INTRO.get(section["anchor"], 4):
                        continue
                    paragraph_count += 1
                    if len(p) > MAX_TEXT:
                        continue
                    joined = (section["text"] + "\n\n" + p).strip()
                    if len(joined) <= MAX_TEXT:
                        section["text"] = joined
    return {"slug": slug, "title": doc["metadata"]["title"],
            "sections": [s for s in sections if len(s["text"]) >= 100]}

def public_doc(path):
    with urlopen(BASE + "/data/" + path + ".json", timeout=12) as r:
        if r.geturl() != BASE + "/data/" + path + ".json" or r.status != 200:
            raise ValueError("Unexpected documentation URL")
        data = r.read(2_000_001)
    if len(data) > 2_000_000:
        raise ValueError("Unexpected documentation size")
    return json.loads(data)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--verify-published", action="store_true")
    args = parser.parse_args()
    revision = subprocess.check_output(["git","-C",str(args.checkout),"rev-parse","swift-6.4-fcs^{commit}"], text=True).strip()
    if revision != REVISION:
        raise SystemExit("Unexpected upstream Swift book tag")
    with tempfile.TemporaryDirectory(prefix="faro-swift-book-") as tmp:
        folder = Path(tmp)
        with tempfile.TemporaryFile() as archive:
            subprocess.run(["git","-C",str(args.checkout),"archive",REVISION,"TSPL.docc"], stdout=archive, check=True)
            archive.seek(0)
            subprocess.run(["tar","-xf","-","-C",tmp], stdin=archive, check=True)
        render = folder / "render"
        docc = ["docc"] if shutil.which("docc") else ["xcrun","docc"]
        subprocess.run(docc + ["convert",str(folder/"TSPL.docc"),"--output-dir",str(render)], check=True, stdout=subprocess.PIPE)
        root = render / "data" / MODULE
        if json.loads(root.with_suffix(".json").read_text())["metadata"]["title"] != BOOK:
            raise ValueError("Unexpected edition")
        chapters = [chapter(json.loads((root / (s + ".json")).read_text()), s) for s in CHAPTERS]
    if args.verify_published:
        if public_doc(MODULE)["metadata"]["title"] != BOOK:
            raise ValueError("Published edition title differs")
        for item in chapters:
            published = chapter(public_doc(MODULE + "/" + item["slug"]), item["slug"])
            if published != item:
                raise ValueError("Published headings or passages differ: " + item["slug"])
    data = {"edition": "6.4", "revision": REVISION, "base": BASE + "/" + MODULE, "chapters": chapters}
    encoded = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()
    if args.check:
        if not DEST.exists() or encoded != DEST.read_bytes():
            raise SystemExit("The Swift excerpts differ from the pinned source")
    else:
        DEST.write_bytes(encoded)
    print(f"{len(chapters)} chapters, {sum(len(c['sections']) for c in chapters)} sections, {len(encoded)} bytes, sha256 {hashlib.sha256(encoded).hexdigest()}")

if __name__ == "__main__":
    main()
