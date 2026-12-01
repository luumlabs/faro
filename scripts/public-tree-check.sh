#!/bin/bash
# Is this checkout's HEAD exactly the public commit? What is published (the Mac release, the TestFlight / App Store
# build) is built from the public source it corresponds to: the tree publicar/build-public.sh commits for HEAD, which is
# `git archive HEAD` without what publicar/exclude.txt names (and FUNDING.yml, which it adds when Sponsors is on).
# Shared by desktop/scripts/release-mac.sh and mobile/scripts/build-ios-push.sh, so both make the same check.
#
# Usage: scripts/public-tree-check.sh <repo root> <public copy> [<public commit>]
#   <public commit> is any commit of the public copy; without it, the HEAD of the public copy.
# Prints, on stdout, one `key=value` per line (the callers read them; this script has no shell of its own to pass them in):
#   sha=<the public commit, in full>       empty when there is none to find
#   status=ok|missing|differs              the same tree / no public commit / another tree
#   message=<what to tell the person>      in Spanish, without a «✗» or «⚠» (the caller adds it)
# Exit: 0 when the tree is the public commit, 1 when it is not or there is none. Changes nothing in either repository.
set -euo pipefail
ROOT="${1:?falta la raíz del repositorio}"
PUBDIR="${2:?falta la copia pública}"
PUB_SHA="${3:-}"
# Nothing from the caller's git environment may point git at another repository.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES

say() { # <sha> <status> <message>
  printf 'sha=%s\nstatus=%s\nmessage=%s\n' "$1" "$2" "$3"
}

if [[ -z "$PUB_SHA" ]]; then
  PUB_SHA="$(git -C "$PUBDIR" rev-parse --verify --quiet HEAD 2>/dev/null || true)"
fi
PUB_SHA="$(git -C "$PUBDIR" rev-parse --verify --quiet "$PUB_SHA^{commit}" 2>/dev/null || true)"
if [[ -z "$PUB_SHA" ]]; then
  say "" missing "No encuentro el commit público en $PUBDIR: construye la copia con publicar/build-public.sh (o usa --public-commit con FARO_PUBLIC_DIR)."
  exit 1
fi
# What HEAD says, not the files on disk: an uncommitted edit is not what the public commit was built from.
if ! EXCLUDE="$(git -C "$ROOT" show HEAD:publicar/exclude.txt 2>/dev/null)"; then
  # A community checkout has no private publication directory. Compare its complete tracked tree.
  if ! git -C "$ROOT" cat-file -e HEAD:publicar 2>/dev/null &&
    [[ "$(git -C "$ROOT" rev-parse 'HEAD^{tree}')" == "$(git -C "$PUBDIR" rev-parse "$PUB_SHA^{tree}")" ]]; then
    say "$PUB_SHA" ok "Fuente: todos los archivos coinciden con el commit público ${PUB_SHA:0:12}."
    exit 0
  fi
  say "$PUB_SHA" differs "Falta publicar/exclude.txt y no se ha podido verificar una copia comunitaria idéntica."
  exit 1
fi

SRC_TMP="$(mktemp -d "${TMPDIR:-/tmp}/faro-fuente.XXXXXX")"
trap 'rm -rf "$SRC_TMP"' EXIT
mkdir -p "$SRC_TMP/tree"
git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$SRC_TMP/tree"
while IFS= read -r line || [[ -n "$line" ]]; do
  line="$(printf '%s' "${line%%#*}" | sed -e 's/[[:space:]]*$//' -e 's/^[[:space:]]*//')"
  [[ -n "$line" ]] || continue
  rm -rf "$SRC_TMP/tree/${line%/}"
done <<< "$EXCLUDE"
if git -C "$PUBDIR" cat-file -e "$PUB_SHA:.github/FUNDING.yml" 2>/dev/null; then
  mkdir -p "$SRC_TMP/tree/.github"
  git -C "$ROOT" show HEAD:publicar/opcional/FUNDING.yml > "$SRC_TMP/tree/.github/FUNDING.yml" 2>/dev/null || true
fi
srcgit() { git -C "$SRC_TMP/tree" -c core.hooksPath=/dev/null -c core.excludesFile=/dev/null "$@"; }
srcgit init -q --template=
srcgit add --all --force .
HERE_TREE="$(srcgit write-tree)"
PUB_TREE="$(git -C "$PUBDIR" rev-parse "$PUB_SHA^{tree}")"
if [[ "$HERE_TREE" != "$PUB_TREE" ]]; then
  say "$PUB_SHA" differs "El commit público ${PUB_SHA:0:12} no es este código (HEAD $(git -C "$ROOT" rev-parse --short HEAD) sin lo que exclude.txt quita): vuelve a construir la copia con publicar/build-public.sh y súbela."
  exit 1
fi
say "$PUB_SHA" ok "Fuente: el commit público ${PUB_SHA:0:12} es este código."
