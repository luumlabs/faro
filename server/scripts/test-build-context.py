#!/usr/bin/env python3
"""Exercise the server and guest build-context filters with synthetic files and real BuildKit."""
import io
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[2]


def check(context, dockerfile, required, unrelated):
    with tempfile.TemporaryDirectory() as temporary:
        stage = Path(temporary)
        for name in (*required, *unrelated):
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("Synthetic Faro build input\n")

        recipe = stage / dockerfile
        recipe.parent.mkdir(parents=True, exist_ok=True)
        recipe.write_text("FROM scratch\nCOPY . /\n")
        # Docker prefers a recipe-specific filter over the one at the context root.
        for name in (".dockerignore", dockerfile + ".dockerignore"):
            if (context / name).is_file():
                shutil.copyfile(context / name, stage / name)

        archive = subprocess.check_output([
            "docker", "buildx", "build", "--progress=quiet", "--network=none",
            "--output=type=tar,dest=-", "--file", dockerfile, ".",
        ], cwd=stage)
        with tarfile.open(fileobj=io.BytesIO(archive)) as result:
            visible = {str(Path(entry.name)) for entry in result if not entry.isdir()}

        if visible != set(required):
            raise RuntimeError(f"{dockerfile}: missing {sorted(set(required) - visible)}, "
                               f"unexpected {sorted(visible - set(required))}")
        print(f"{dockerfile}: verified {len(required)} inputs and excluded {len(unrelated)} local files.")


if __name__ == "__main__":
    check(ROOT, "server/deploy/Dockerfile", [
        "package.json", "ui/src/main.tsx", "ui/src/styles/base.css", "ui/tsconfig.json",
        "mobile/plugins/faro-secure/package.json", "desktop/build/icon.png", "native/tsnet/main.go",
        "server/tsconfig.json", "server/mcp/tsconfig.json", "server/src/main.ts",
        "server/src/services/connectors.json", "server/licenses/packages.json",
        "server/src/tools/data/swift-book-6.4.json", "server/licenses/swift-book/LICENSE.txt",
        "server/licenses/swift-book/NOTICE.txt",
        "server/deploy/debian/build.sh", "server/deploy/linux-dependencies.json",
        "server/scripts/prepare-linux-dependencies.mjs", "scripts/licenses.mjs",
    ], [
        ".env", "ui/.env.local", "mobile/ios/App/Signing.local.xcconfig", "mobile/build/sample.ipa",
        "desktop/build/debug.log", "native/tsnet/bin/local-test", "server/.env",
        "server/build/vendor/sample.log", "server/mcp/proton/dist/index.mjs",
        "server/test/local.txt", "server/src/debug.log", "server/src/.draft.ts", "server/src/.drafts/work.ts",
        "server/src/tools/data/private.json", "server/licenses/swift-book/temp.txt",
        "server/src/node_modules/example/index.ts", "mobile/plugins/faro-secure/build/output",
        "server/deploy/debian/tmp/local-output.log",
    ])
    check(ROOT / "server/deploy/desktop", "Dockerfile",
          ["bridge.py", "desktop_session.py", "session.sh"],
          [".env", "macos_guest.py", "local-session.log", "__pycache__/bridge.pyc",
           "local/bridge.py"])
