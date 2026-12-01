#!/bin/sh
set -eu
arch=$(dpkg --print-architecture)
case "$arch" in amd64|arm64) ;; *) exit 1 ;; esac
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
while read -r digest archive; do
  curl --fail --show-error --silent --location --retry 3 --proto '=https' --proto-redir '=https' \
    --output "$archive" "https://static.rust-lang.org/dist/2025-11-10/$archive"
  printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status
  tar --no-same-owner -xJf "$archive"
  sh "${archive%.tar.xz}/install.sh" --prefix=/opt/rust --disable-ldconfig
done < "/recipe/rust-$arch.sha256"
