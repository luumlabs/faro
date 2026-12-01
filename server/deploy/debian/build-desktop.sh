#!/bin/sh
set -eu
src=$1
icon=$2
legal=$3
version=$4
out=$5
ui=$6
protocol=$7
dpkg --validate-version "$version"
arch=$(dpkg --print-architecture)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
app=com.luumlabs.Faro.Base
install -Dm755 "$src/faro-base" "$stage/usr/bin/faro-base"
share="$stage/usr/share/faro-base"
install -d "$share"
install -m644 "$src/faro-base.apparmor" "$src/chat_window.py" "$src/window-transport.mjs" "$src/wayland_share.py" "$src/wayland_portal.py" "$src/wayland_monitor.py" "$protocol" "$share/"
cc -std=gnu11 -O2 -Wall -Wextra -Werror -Wformat -Werror=format-security -fstack-protector-strong \
    -Wl,-z,relro,-z,now "$src/wayland_monitor.c" -o "$share/faro-wayland-monitor" $(pkg-config --cflags --libs libpipewire-0.3)
install -Dm644 "$src/wayland.conf" "$stage/usr/lib/systemd/user/faro-server.service.d/10-wayland.conf"
cp -R "$ui" "$share/ui"
install -Dm644 "$src/$app.desktop" "$stage/usr/share/applications/$app.desktop"
install -Dm644 "$icon" "$stage/usr/share/icons/hicolor/512x512@2/apps/$app.png"
install -d "$stage/usr/share/pixmaps"
ln -s "../icons/hicolor/512x512@2/apps/$app.png" "$stage/usr/share/pixmaps/$app.png"
install -d "$stage/DEBIAN" "$stage/usr/share/doc/faro-base-desktop" "$out"
install -m755 "$src/postinst" "$src/prerm" "$stage/DEBIAN/"
cat "$legal/NOTICE.md" "$legal/LICENSE.md" > "$stage/usr/share/doc/faro-base-desktop/copyright"
cat > "$stage/DEBIAN/control" <<EOF
Package: faro-base-desktop
Version: $version
Architecture: $arch
Section: net
Priority: optional
Maintainer: Luum Labs <luumlabs@users.noreply.github.com>
Homepage: https://github.com/luumlabs/faro
Depends: faro-server (= $version), python3 (>= 3.10), python3-gi, gir1.2-gtk-4.0 (>= 4.6), gir1.2-webkit-6.0, qrencode, systemd, python3-gst-1.0, python3-pil, libpipewire-0.3-0t64 | libpipewire-0.3-0, gstreamer1.0-pipewire, gstreamer1.0-plugins-base, xdg-desktop-portal
Description: Desktop controls for a personal Faro base
 Chat on your Linux computer, run your local service and pair mobile
 devices over your private network.
EOF
dpkg-deb --root-owner-group --build "$stage" "$out/faro-base-desktop_${version}_${arch}.deb"
