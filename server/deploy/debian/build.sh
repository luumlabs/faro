#!/bin/sh
set -eu
runtime=${1:?pass the Node executable}
license=${2:?pass its distribution license}
kind=${3:?pass development or release}
root=/package
version=$(node -p "require('/packaging/package.json').version")-19
if [ -n "${FARO_DEB_CANDIDATE:-}" ]; then
  printf '%s\n' "$FARO_DEB_CANDIDATE" | grep -Eq '^[1-9][0-9]*\.[1-9][0-9]*$' || {
    echo "Expected a numeric workflow run and attempt for FARO_DEB_CANDIDATE." >&2
    exit 1
  }
  version="${version}~ci${FARO_DEB_CANDIDATE}"
elif [ "$kind" = development ]; then
  version="${version}~dev1"
fi
arch=$(dpkg --print-architecture)
case "$arch" in amd64|arm64) ;; *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; esac
dpkg --validate-version "$version"
install -d "$root/DEBIAN" "$root/usr/bin" "$root/usr/lib/systemd/user" "$root/usr/share/doc/faro-server" /packages
case "$kind" in
  release)
    notice=$(dirname "$runtime")/OPENSSL-NOTICE
    test -s "$notice" && test -s "$license"
    grep -aq 'CRYPTOGAMS by ' "$notice"
    grep -aq 'see OPENSSL-NOTICE' "$runtime"
    if grep -aq 'CRYPTOGAMS by ' "$runtime"; then echo 'Executable includes a credit outside its notice.' >&2; exit 1; fi
    install -m 0644 "$notice" "$root/opt/faro/OPENSSL-NOTICE"
    ;;
  development) ;;
  *) echo "Unknown package kind." >&2; exit 1 ;;
esac
cp --remove-destination "$runtime" "$root/opt/faro/bin/node"
install -m 0644 "$license" "$root/opt/faro/Node-LICENSE"
"$root/opt/faro/bin/node" -e 'const load = require("node:module").createRequire("/package/opt/faro/server/dist/faro-server.js"); const db = load("better-sqlite3")(":memory:"); if (db.prepare("SELECT 42 AS value").get().value !== 42) process.exit(1); db.close()'
ln -s /opt/faro/bin/faro-server "$root/usr/bin/faro-server"
install -m 0644 /packaging/faro-server.service "$root/usr/lib/systemd/user/faro-server.service"
install -m 0644 /packaging/faro-server-health.service /packaging/faro-server-health.timer "$root/usr/lib/systemd/user/"
install -Dm 0755 /packaging/faro-server-health "$root/usr/lib/faro-server/faro-server-health"
cat "$root/opt/faro/NOTICE.md" "$root/opt/faro/LICENSE.md" > "$root/usr/share/doc/faro-server/copyright"
{
  printf 'Version: %s\nArchitecture: %s\nInstalled-Size: %s\n' "$version" "$arch" "$(du -sk "$root" | cut -f1)"
  cat /packaging/control
} > "$root/DEBIAN/control"
dpkg-deb --root-owner-group -Zxz -z4 --threads-max=2 --build "$root" "/packages/faro-server_${version}_${arch}.deb"
sh /packaging/build-desktop.sh /packaging/desktop /packaging/icon.png "$root/opt/faro" "$version" /packages /packaging/ui /packaging/desktop_session.py
