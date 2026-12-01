#!/bin/zsh
# Publishes Faro for Mac as a GitHub Release; installed copies find it and update themselves (desktop/src/updater.ts).
#
#   desktop/scripts/release-mac.sh --init-key                         once: create the release key, embed its public half
#   desktop/scripts/release-mac.sh 0.2.0 --bump                       first: version 0.2.0 in desktop/package.json, committed
#   desktop/scripts/release-mac.sh 0.2.0 --notes-file notas.md        build, sign and publish v0.2.0
#   desktop/scripts/release-mac.sh 0.2.0 --notes "Arreglos." --dry-run   everything except the upload
#   desktop/scripts/release-mac.sh 0.2.0 --check-source               only the source checks below, nothing built
#
# What is published is built from the public source it is tagged at (NOTICE.md: each release is tagged v<version>):
# --bump commits desktop/package.json with the version; then publicar/build-public.sh makes
# the public copy of that commit and it is pushed to the repo; then this builds it. The build number is not in the
# source: it is the UTC minute of the build, YYMMDDHHMM (scripts/build-number.sh, the one every Mac and iPhone build
# takes), so each binary has its own and a later one a higher one. Before building, the checkout must
# be clean and its HEAD, without what publicar/exclude.txt leaves out, must be the tree of the public commit (the HEAD
# of ../Faro-publico, or --public-commit), which must be on GitHub; the tag is created on that commit. node_modules
# must be what package-lock.json names and faro-tsnet's Go modules what go.sum names (scripts/lockfile-check.mjs,
# scripts/gomod-check.mjs). Every native part is built again and
# Electron unpacked again from its checked download (FARO_REBUILD_NATIVE=1). A --dry-run only warns when a source
# check fails.
#
# Options
#   --public-commit sha the public commit to tag (else the HEAD of FARO_PUBLIC_DIR, else ../Faro-publico)
#   --repo owner/name   where to publish (else FARO_RELEASE_REPO, else desktop/package.json faro.updates.repos[0]/repo)
#   --notes "…" | --notes-file f   what the app shows under «Actualizar ahora» (default: «Mejoras y correcciones.»)
#   --draft             a draft release (installed copies do not see it until you publish it on GitHub)
#   --allow-private     publish to a private repo anyway (installed copies cannot download from one)
#   --dry-run           build, zip, sign and verify, but do not upload
#   --no-notarize       skip Apple's notarization (a copy downloaded by someone else will be blocked by Gatekeeper:
#                       only for a build you install yourself)
#
# Notarization (once): store the credentials in the keychain under the profile «faro-notary» (or FARO_NOTARY_PROFILE):
#   xcrun notarytool store-credentials faro-notary --apple-id <tu Apple ID> --team-id <tu Team ID>
#   (it asks for an app-specific password from account.apple.com › Inicio de sesión y seguridad; nothing is kept here)
#
# Steps: the release key (created on first use, outside the repo; release-tool.mjs) → a build with that build
# number into desktop/publish/<version>/ (never release/, where the running Faro lives) → it must be signed with your
# Apple certificate (installed copies only accept the same signer) → `ditto -c -k --keepParent` (keeps the
# signatures) → latest-mac.json (version, build, notes, url, sha256, size, minimum macOS) signed with the release key
# → checked the way the app will check it → `gh release create vX.Y.Z --target <public commit>` with the zip,
# latest-mac.json and its .sig.
set -euo pipefail
# The stapled ticket and everything else written into the app is readable by everyone (check-modes.sh, below).
umask 022
SELF="${0:A}"
CALLER="$PWD"
cd "$(dirname "$SELF")/.."
DESKTOP="$(pwd)"
TOOL=(node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/release-tool.mjs)

VERSION=""
REPO="${FARO_RELEASE_REPO:-}"
NOTES=""
NOTES_FILE=""
DRY=0
DRAFT=0
NOTARIZE=1
ALLOW_PRIVATE=0
INIT_KEY=0
BUMP=0
CHECK_ONLY=0
PUB_SHA=""
while (( $# )); do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --notes) NOTES="$2"; shift 2 ;;
    --notes-file) NOTES_FILE="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --draft) DRAFT=1; shift ;;
    --no-notarize) NOTARIZE=0; shift ;;
    --allow-private) ALLOW_PRIVATE=1; shift ;;
    --init-key) INIT_KEY=1; shift ;;
    --bump) BUMP=1; shift ;;
    --check-source) CHECK_ONLY=1; shift ;;
    --public-commit) PUB_SHA="$2"; shift 2 ;;
    -h|--help) sed -n '2,36p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "opción desconocida: $1" >&2; exit 2 ;;
    *) [[ -z "$VERSION" ]] || { echo "sobra: $1" >&2; exit 2; }; VERSION="$1"; shift ;;
  esac
done

# --notes-file is read from where the script was called, and checked now: not after a build and a notarization.
if [[ -n "$NOTES_FILE" ]]; then
  [[ "$NOTES_FILE" == /* ]] || NOTES_FILE="$CALLER/$NOTES_FILE"
  [[ -f "$NOTES_FILE" && -r "$NOTES_FILE" ]] || { echo "no puedo leer --notes-file: $NOTES_FILE" >&2; exit 2; }
fi
if ! node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const notes = (process.argv[1] ? readFileSync(process.argv[1], "utf8") : process.argv[2]).trim();
  if (notes.length > 20_000) { console.error("Las notas superan los 20.000 caracteres que admite la actualización."); process.exit(2); }
' "$NOTES_FILE" "$NOTES"; then exit 2; fi

if (( INIT_KEY )); then
  "${TOOL[@]}" key --init >/dev/null
  echo "Listo. Ahora compila e instala esta versión una vez a mano (desktop/scripts/assemble-mac.sh): desde ella, Faro se actualiza solo."
  exit 0
fi

pkg() { node -p "const p=require('./package.json'); $1"; }
[[ -n "$REPO" ]] || REPO="$(pkg "(Array.isArray(p.faro?.updates?.repos) && p.faro.updates.repos[0]) || p.faro?.updates?.repo || ''")"
repo_pattern='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
[[ "$REPO" =~ $repo_pattern ]] || { echo "repositorio no válido: '$REPO' (usa --repo owner/name)" >&2; exit 2; }
FIRST_REPO="$(pkg "(Array.isArray(p.faro?.updates?.repos) && p.faro.updates.repos[0]) || p.faro?.updates?.repo || ''")"
if [[ "$REPO" != "$FIRST_REPO" ]]; then
  echo "⚠ $REPO no es el primer repositorio que llevan las copias ($FIRST_REPO): leen ese primero, y si tiene versiones no verán lo publicado en $REPO (al final, check-feed lo comprueba)." >&2
fi
[[ -n "$VERSION" ]] || VERSION="$(pkg "p.version")"
VERSION="${VERSION#v}"
version_pattern='^[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?$'
[[ "$VERSION" =~ $version_pattern ]] || { echo "versión no válida: $VERSION" >&2; exit 2; }
TAG="v$VERSION"
ROOT="$(git -C "$DESKTOP" rev-parse --show-toplevel)"
# What is published is checked against the public copy that publicar/ builds; the public copy itself has no publicar/.
[[ -f "$ROOT/publicar/exclude.txt" ]] || { echo "✗ Falta publicar/exclude.txt: release-mac.sh solo se ejecuta desde el repositorio privado, del que sale la copia pública." >&2; exit 1; }
# Nothing from the caller's git environment may point git at another repository.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
dirty() { git -C "$ROOT" status --porcelain --untracked-files=normal; }

# --bump: the version, committed, so the public copy of that commit carries it. A version that is already the committed
# one has nothing to commit: the build number is not kept in the source (scripts/build-number.sh).
if (( BUMP )); then
  [[ -z "$(dirty)" ]] || { head -20 <<< "$(dirty)" >&2; echo "✗ Hay cambios sin commit: --bump hace un commit solo con la versión." >&2; exit 1; }
  if [[ "$(pkg "p.version")" == "$VERSION" ]]; then
    echo "✓ desktop/package.json ya es la $VERSION: no hay nada que subir."
  else
    node -e "
const fs = require('fs'), p = JSON.parse(fs.readFileSync('package.json', 'utf8'))
p.version = process.argv[1]
fs.writeFileSync('package.json', JSON.stringify(p, null, 2) + '\n')
" "$VERSION"
    git -C "$ROOT" commit -q -m "Faro $VERSION: la versión que se publica" -- desktop/package.json
    echo "✓ desktop/package.json: $VERSION, en el commit $(git -C "$ROOT" rev-parse --short HEAD)."
  fi
  echo "  Ahora: publicar/build-public.sh, subir esa copia a $REPO, y después: desktop/scripts/release-mac.sh $VERSION"
  exit 0
fi

# The build number is this build's own: the UTC minute it starts in. The source does not carry one.
BUILD="$(bash "$ROOT/scripts/build-number.sh")"
if [[ "$(pkg "p.version")" != "$VERSION" ]]; then
  if (( DRY || CHECK_ONLY )); then
    echo "⚠ desktop/package.json no es la $VERSION (para publicar: --bump primero)." >&2
  else
    echo "✗ desktop/package.json no es la $VERSION: primero desktop/scripts/release-mac.sh $VERSION --bump" >&2
    exit 1
  fi
fi

# ── the public source this build corresponds to ─────────────────────────────────────────────────────────────────
problem() {
  if (( DRY || CHECK_ONLY )); then echo "⚠ $*" >&2; SOURCE_OK=0; else echo "✗ $*" >&2; exit 1; fi
}
SOURCE_OK=1
PUBDIR="${FARO_PUBLIC_DIR:-$(dirname "$ROOT")/Faro-publico}"
if [[ -n "$(dirty)" ]]; then
  head -20 <<< "$(dirty)" >&2
  problem "Hay cambios sin commit: lo publicado tiene que salir de un commit, el que la copia pública lleva."
fi
# The same check the iPhone build makes (mobile/scripts/build-ios-push.sh): HEAD, without what publicar/exclude.txt
# leaves out, is the tree of the public commit.
TREE_OUT="$(bash "$ROOT/scripts/public-tree-check.sh" "$ROOT" "$PUBDIR" "$PUB_SHA" || true)"
PUB_SHA="$(sed -n 's/^sha=//p' <<< "$TREE_OUT")"
TREE_MESSAGE="$(sed -n 's/^message=//p' <<< "$TREE_OUT")"
if [[ "$(sed -n 's/^status=//p' <<< "$TREE_OUT")" == ok ]]; then echo "$TREE_MESSAGE"; else problem "${TREE_MESSAGE:-No pude comprobar el commit público.}"; fi
if [[ -n "$PUB_SHA" ]]; then
  if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
    if [[ "$(gh api "repos/$REPO/commits/$PUB_SHA" -q .sha 2>/dev/null)" != "$PUB_SHA" ]]; then
      problem "El commit público ${PUB_SHA:0:12} no está en $REPO: súbelo antes de publicar (la etiqueta $TAG va sobre él)."
    fi
  elif (( ! DRY )); then
    problem "Sin gh no puedo comprobar que el commit público esté en $REPO."
  fi
fi
# What the build takes from outside the repository (gitignored, so no diff shows it) is what the repository names:
# every installed npm package is the version package-lock.json has, and each Go module faro-tsnet is built from is,
# hashed again in the module cache, what go.sum has. Electron is unpacked again from its checked download
# (assemble-mac.sh, FARO_REBUILD_NATIVE=1).
if ! LOCK_OUT="$(node "$ROOT/scripts/lockfile-check.mjs" "$ROOT" 2>&1)"; then
  head -10 <<< "$LOCK_OUT" >&2
  problem "node_modules no es lo que dice package-lock.json: ejecuta npm ci en $ROOT y vuelve a empezar."
fi
if [[ -f "$ROOT/.toolchain/env.sh" ]]; then
  if ! GO_OUT="$(source "$ROOT/.toolchain/env.sh" && node "$ROOT/scripts/gomod-check.mjs" "$ROOT/native/tsnet" 2>&1)"; then
    head -10 <<< "$GO_OUT" >&2
    problem "Los módulos de Go de faro-tsnet no son lo que dice go.sum: bórralos de .toolchain/gopath/pkg/mod y vuelve a bajarlos (GOPROXY= native/tsnet/build.sh)."
  fi
else
  problem "Falta la cadena de Go del proyecto ($ROOT/.toolchain): native/tsnet/build.sh dice cómo instalarla."
fi
if (( CHECK_ONLY )); then
  (( SOURCE_OK )) && { echo "✓ La fuente está lista para publicar $TAG sobre ${PUB_SHA:0:12}."; exit 0; }
  exit 1
fi
newer() { node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e "import { compareVersions } from '$DESKTOP/src/update-core.ts'; process.exit(compareVersions(process.argv[1], process.argv[2]) > 0 ? 0 : 1)" "$1" "$2"; }

for tool in node ditto codesign xcrun spctl; do command -v "$tool" >/dev/null || { echo "falta $tool" >&2; exit 1; }; done
if (( ! DRY )); then
  command -v gh >/dev/null || { echo "falta gh (GitHub CLI): brew install gh && gh auth login" >&2; exit 1; }
  gh auth status >/dev/null 2>&1 || { echo "gh no tiene sesión: gh auth login" >&2; exit 1; }
fi

# The repo: installed copies download anonymously, so a private repo cannot serve them.
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  VIS="$(gh repo view "$REPO" --json visibility -q .visibility 2>/dev/null || echo UNKNOWN)"
  if [[ "$VIS" != PUBLIC ]]; then
    echo "⚠ $REPO es ${VIS:l}: las copias instaladas no pueden descargar de un repositorio privado (verán «el repositorio de versiones es privado»)." >&2
    if (( ! DRY && ! ALLOW_PRIVATE )); then echo "  Publica cuando $REPO sea público, en otro público con --repo owner/name, o usa --allow-private." >&2; exit 1; fi
  fi
  if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then echo "$TAG ya existe en $REPO" >&2; exit 1; fi
  LATEST="$(gh release view --repo "$REPO" --json tagName -q .tagName 2>/dev/null || true)"
  if [[ -n "$LATEST" ]] && ! newer "$VERSION" "${LATEST#v}"; then echo "$VERSION no es más nueva que la última publicada ($LATEST)" >&2; exit 1; fi
elif (( DRY )); then
  echo "(sin gh: no compruebo el repositorio ni las versiones publicadas)" >&2
fi

MODE=""
(( DRAFT )) && MODE+=" (borrador)"
(( DRY )) && MODE+=" [ensayo: no se sube nada]"
echo "== Faro $VERSION ($BUILD) → $REPO$MODE"

# 1. The release key (created the first time; its public half must already be in desktop/package.json).
"${TOOL[@]}" key --ensure >/dev/null

# 2. Build into publish/<version>/ with this build's number.
OUT="publish/$VERSION"
FARO_REBUILD_NATIVE=1 FARO_SIGN_TIMESTAMP=1 FARO_OUT_DIR="$OUT" FARO_VERSION="$VERSION" FARO_BUILD="$BUILD" scripts/assemble-mac.sh
APP="$OUT/Faro.app"
# What codesign says is read whole before it is searched: with pipefail, `codesign … | grep -q` fails whenever grep
# stops at the first match while codesign is still writing (SIGPIPE), and a good signature would read as a bad one.
if ! grep -q 'anchor apple generic' <<< "$(codesign -d -r- "$APP" 2>&1)"; then
  echo "✗ La app quedó firmada ad hoc: las copias instaladas solo aceptan versiones firmadas con tu certificado de Apple." >&2
  exit 1
fi
# Installed copies with the hardened runtime refuse an update without it (update-core.ts stageUpdate).
if ! grep -q 'flags=0x[0-9a-f]*([^)]*runtime' <<< "$(codesign -dv "$APP" 2>&1)"; then
  echo "✗ La app quedó sin el runtime reforzado: las copias instaladas no aceptarían esta versión." >&2
  exit 1
fi

# 3. Notarization: Apple checks the build and gives it a ticket, stapled into the app, so the Mac of whoever
#    downloads it opens it without «no se puede abrir porque Apple no puede comprobar…». Only a Developer ID
#    Application certificate can be notarized (an Apple Development one is for this Mac only).
ZIP="$OUT/Faro-$VERSION-mac.zip"
rm -f "$ZIP"
if (( NOTARIZE )); then
  if ! grep -q '^Authority=Developer ID Application' <<< "$(codesign -dvv "$APP" 2>&1)"; then
    echo "✗ La app no está firmada con un certificado «Developer ID Application»: Apple no la notariza y la Mac de otra persona la bloquearía." >&2
    echo "  Crea ese certificado en Xcode › Ajustes › Cuentas › Gestionar certificados, o usa --no-notarize para una copia solo tuya." >&2
    exit 1
  fi
  PROFILE="${FARO_NOTARY_PROFILE:-faro-notary}"
  SUBMIT="$OUT/notarize.zip"
  rm -f "$SUBMIT"
  ditto -c -k --keepParent --norsrc "$APP" "$SUBMIT"
  echo "Enviando a Apple para notarizar (suele tardar unos minutos)…"
  if ! NOTARY="$(xcrun notarytool submit "$SUBMIT" --keychain-profile "$PROFILE" --wait 2>&1)"; then
    printf '%s\n' "$NOTARY" >&2
    echo "✗ No se pudo enviar a notarizar. Si faltan las credenciales: xcrun notarytool store-credentials $PROFILE --apple-id … --team-id …" >&2
    exit 1
  fi
  rm -f "$SUBMIT"
  ID="$(sed -n 's/^ *id: //p' <<< "$NOTARY" | sed -n 1p)"
  echo "Apple: envío ${ID:-<sin id>}, $(sed -n 's/^ *status: //p' <<< "$NOTARY" | tail -n 1)"
  if ! grep -q 'status: Accepted' <<< "$NOTARY"; then
    printf '%s\n' "$NOTARY" >&2
    echo "✗ Apple no aceptó la versión. El motivo: xcrun notarytool log ${ID:-<id>} --keychain-profile $PROFILE" >&2
    exit 1
  fi
  bash scripts/staple-ticket.sh "$APP"
  xcrun stapler validate "$APP" >/dev/null
  # What Gatekeeper will say on someone else's Mac.
  spctl --assess --type execute "$APP" || { echo "✗ Gatekeeper no acepta la app ya notarizada." >&2; exit 1; }
  echo "Notarizada y con el recibo grapado."
else
  echo "⚠ Sin notarizar: en la Mac de otra persona, macOS bloqueará esta copia al abrirla." >&2
  if (( ! DRY && ! DRAFT )); then echo "  No publico sin notarizar. Usa --draft o --dry-run con --no-notarize, o quita --no-notarize." >&2; exit 1; fi
fi

# The stapled app is started once, as someone who downloads it will: a launch that dies stops the release here.
bash scripts/check-app-runs.sh "$APP" || { echo "✗ La app no arranca: no se publica." >&2; exit 1; }
# What someone downloads is readable by everyone: an app with owner-only files installs a protection nobody can verify.
bash scripts/check-modes.sh "$APP" || { echo "✗ La app tiene archivos que solo puede leer su dueño: no se publica." >&2; exit 1; }

# 4. Zip (ditto keeps the code signatures and the stapled ticket intact), notes, signed manifest, and the app's own checks.
# --norsrc: no «._» entries for the extended attributes the build left on every file (macOS puts com.apple.provenance
# on them: ~16000 AppleDouble entries). The signature does not depend on them: `verify` below unzips the result and
# checks the code signature and the stapled ticket.
ditto -c -k --keepParent --norsrc "$APP" "$ZIP"
NOTES_OUT="$OUT/notes.md"
if [[ -n "$NOTES_FILE" ]]; then cp "$NOTES_FILE" "$NOTES_OUT"
elif [[ -n "$NOTES" ]]; then printf '%s\n' "$NOTES" > "$NOTES_OUT"
else printf 'Mejoras y correcciones.\n' > "$NOTES_OUT"; fi
"${TOOL[@]}" manifest --app "$APP" --zip "$ZIP" --repo "$REPO" --tag "$TAG" --notes-file "$NOTES_OUT" --out "$OUT"
VERIFY=(--dir "$OUT" --app "$APP")
(( NOTARIZE )) && VERIFY+=(--notarized)
"${TOOL[@]}" verify "${VERIFY[@]}"

ASSETS=("$ZIP" "$OUT/latest-mac.json" "$OUT/latest-mac.json.sig")
if (( DRY )); then
  echo "Ensayo terminado. Se subiría a $REPO como $TAG:"
  for a in "${ASSETS[@]}"; do echo "  $DESKTOP/$a"; done
  exit 0
fi

# 5. Publish.
FLAGS=(--repo "$REPO" --title "Faro $VERSION" --notes-file "$NOTES_OUT")
if (( DRAFT )); then FLAGS+=(--draft); else FLAGS+=(--latest); fi
# The tag goes on the public commit this was built from, never on whatever the default branch is by then.
gh release create "$TAG" --target "$PUB_SHA" "${FLAGS[@]}" "${ASSETS[@]}"
echo "✓ Publicada Faro $VERSION ($BUILD) en $REPO, etiquetada $TAG sobre ${PUB_SHA:0:12}."
# What an installed copy will see, for real and without a session (the download link behind GitHub's redirect too).
(( DRAFT )) || "${TOOL[@]}" check-feed --repo "$REPO" --expect-version "$VERSION" || echo "⚠ La versión está publicada, pero una copia instalada aún no la vería: revisa el aviso de arriba." >&2
