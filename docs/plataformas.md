<p align="right"><b>English</b> · <a href="plataformas.es.md">Español</a></p>

# Faro on Linux, servers and mobile devices

A base stores conversations, branches, files, settings, permissions and backups. Mobile clients pair with it over the private tunnel. A graphical workspace is an identifiable session that the base can open on its host or in an isolated guest. A server can offer a graphical workspace on a machine without a monitor.

| Base | Where Faro acts | Planned clients |
| --- | --- | --- |
| Mac desktop | The native macOS session. The VM bridge detects guest permissions. Interaction after consent still needs verification. | iPhone, iPad, and the GitHub Android client under test. |
| Linux desktop PC | Local GTK chat, an isolated graphical workspace, or one monitor shared from the desktop portal. | Local desktop, iPhone, iPad and Android. |
| Headless Linux or OCI container | A companion Linux desktop with a virtual display. A full Linux VM is optional where the host supports virtualization. | iPhone, iPad and Android. |
| Mac managed from a terminal | A Linux container runs Linux. A macOS VM on supported Apple hardware can host the base and its graphical adapter. | iPhone, iPad and Android. |

Windows informs the terminal experience and is a possible later guest. Supporting another base requires an installer, updates and acceptance tests for that host.

## Implementation decisions

- **Common protocol for every phone.** Reuse [authentication](../server/src/api/auth.ts), the [event socket](../server/src/api/ws.ts) and [private tunnel](../native/tsnet). Discover the capabilities of both the chosen base and workspace on connection. Credentials and permissions belong to the paired device and base. Access to a macOS screen does not grant Contacts or Keychain privileges.
- **Identify the workspace.** Bind observations and input to the session ID, generation and scale. Invalidate pending input after a desktop, geometry or control change. Let the person stop or take over from the phone. After a disconnect, recover state and the last confirmed action. Observe the screen again before retrying a click with an uncertain outcome.
- **Separate storage.** Give the base a persistent volume and the guest its own disk or volume. Communicate over a local socket or an authenticated private network. Share only the files the owner selects. Deleting a guest preserves chat. The desktop operator runs without access to the container engine socket and the secrets database.
- **Server desktop.** The first adapter runs the TigerVNC X11 server, Openbox and Debian applications in an offline container controlled over a Unix socket. A desktop installation can instead offer the monitor its owner explicitly shares. [Project research](escritorios-investigacion.md)
- **Host privileges.** The base owns [authorization](../server/src/gate/policy.ts). Provide Linux-specific secure storage and a proof of presence before enabling protected operations. Report missing providers in capabilities. Presence confirmed on the phone authorizes only the operation shown.

## Delivery order and acceptance criteria

| Milestone | Changes and dependencies | Acceptance |
| --- | --- | --- |
| 1. Core and transport | Build the tunnel for Linux amd64 and arm64. Then isolate XDG paths, process management and secrets from the [current startup code](../server/src/main.ts). Add local owner enrollment and a supervisor with clean shutdown. | Build and run both architectures. Start without a display, restart with the same identity, back up and restore. Verify logs omit administrative keys and existing Mac setups continue to work. |
| 2. Linux bases | Ship a headless service and multiarch OCI image with a non-root user, persistent volume, health check and local pairing channel. Ship the GTK window with the shared chat in WebKit and integrate desktop portals for control of the user’s graphical session. | Install on a clean PC and server. Pair and revoke a phone. Replace the container while retaining chat and identity. Denying the portal prompt keeps the workspace closed. |
| 3. Interchangeable clients | In parallel with milestone 2, reuse the shared UI. Port networking, keystore, biometrics, app lifecycle, QR, deep links and notifications to Android. Adapt iOS enrollment to the base capabilities. | Pair iPhone, iPad and Android with Mac, Linux Desktop, Linux Server and OCI. Send a message, leave for over a minute, recover a draft, send once and revoke. Repeat across Wi-Fi and cellular and after restarting the base. |
| 4. Headless graphical workspace | Expose create, start, inspect, stop and delete by workspace ID. Test Linux without KVM first. Then evaluate a full Linux VM and a macOS guest where hardware and use rights allow. | From a terminal, open an editor in the guest, enter accented text, save, change resolution and take control from the phone. Verify the guest file, host isolation and chat persistence after guest deletion. |
| 5. Distribution | Sign each mobile channel and test it against supported bases. Keep sales logic in the mobile store packaging. | Restore a purchase on both iPhone and iPad. Install a GitHub release from an independent account and upgrade in place with keys and history intact. Publish tested versions and limits per channel. |

**First increment in this PR.** The [tunnel build script](../native/tsnet/build.sh) accepts `linux/amd64` and `linux/arm64`. Each artifact has a separate destination and is validated before replacing an existing binary. Both builds reuse the pairing protocol and pinned Tailscale version. The Debian package and container are described below. GTK chat and the isolated Linux desktop were verified separately. The Android section below describes the native APK and its verification.

### Verification of this increment

All 31 tunnel tests ran inside an Alpine Linux 3.24.4 VM with kernel 6.18 on arm64. The same suite passed for amd64 under QEMU emulation. It covers interactive enrollment against a local test control service and identity recovery after restart. Both distribution binaries also ran and kept JSON status events separate from diagnostics. To cross-build, run `native/tsnet/build.sh linux/arm64` or `native/tsnet/build.sh linux/amd64`. Use `native/tsnet/build.sh test` to run tests natively on the build host.

Inside that VM a terminal started a 1024 × 768 Xvfb display, opened an X11 window and entered a line through keyboard events. The saved text and two distinct screen captures verified the result. The integrated desktop and mobile handoff are covered below. The Wayland desktop tests and remaining hardware checks are described below.

## Run Faro Server from a Mac terminal

On Apple silicon, the standalone archive includes Node, SQLite and Faro's private tunnel. Extract the directory to a stable location. To create the archive from the signed app built from this branch, run `server/deploy/macos/package.sh /path/to/Faro.app Faro-Server-macOS-arm64.tar.gz`.

```sh
mkdir -p "$HOME/Applications"
tar -xzf Faro-Server-macOS-arm64.tar.gz -C "$HOME/Applications"
"$HOME/Applications/FaroServer/bin/faro-server" serve
```

In another terminal, run `"$HOME/Applications/FaroServer/bin/faro-server" status`. Open the Tailscale sign-in link. Once connected, run the same command with `pair` to display the QR. An iPhone, iPad or Android on the same private network can pair. The base advertises as `faro-mac-server` and uses an available local port. It keeps its identity and chats in `~/Library/Application Support/Faro Server/data`, its key in `~/.config/faro/server.key` and working files in `~/Faro Server/Work`. Retain separate private backups of the key and data for recovery. Faro.app can continue using its own base.

Faro Server remembers the local port assigned on its first start. If another application occupies it, the base stays available on a temporary port and reclaims its usual port on the next start after it becomes free. If a provider requires a fixed OAuth redirect even during a conflict, you can configure a specific port for this base. For example, run `export FARO_PORT=47830` before `serve` or before generating the launchd file below. The file retains that port across restarts. Copy the address Faro displays under **Settings → Connections** into the service.

To start Faro at login, stop the foreground process with Ctrl+C first. Run the following commands under the same account you used to pair your phone.

```sh
cli="$HOME/Applications/FaroServer/bin/faro-server"
job="$HOME/Library/LaunchAgents/com.luumlabs.faro.server.plist"
mkdir -p "$HOME/Library/LaunchAgents"
"$cli" launchd-plist > "$job"
launchctl bootstrap "gui/$(id -u)" "$job"
"$cli" status
```

Unload the service with `launchctl bootout "gui/$(id -u)/com.luumlabs.faro.server"`. To disable it at subsequent logins as well, remove its plist from `~/Library/LaunchAgents`. On a dedicated Mac, `launchd-plist --system` generates a LaunchDaemon that runs as the current account. An administrator can place the package in a stable location accessible at boot, generate the plist from there as the service account, install it as `root:wheel` with mode `0644` in `/Library/LaunchDaemons` and load it with `sudo launchctl bootstrap system /Library/LaunchDaemons/com.luumlabs.faro.server.plist`. Use one service mode per base. The user service has been verified through a process crash and identity recovery. A macOS 27.2.1 guest on Apple silicon was shut down with automatic login disabled, then started again from disk. Before the first graphical login, the system daemon served `/api/health` as the unprivileged service account. The base ID, port and private key with mode `0600` matched the previous boot. [Apple’s launchd services guide](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

To connect a Linux workspace, prepare a guest using the Linux desktop section of this guide. On the Mac, open an SSH tunnel to its private socket. Replace the example host and absolute guest socket path with those for the account running your desktop. Use a new socket name inside a private local directory.

```sh
install -d -m 700 "$HOME/.faro-sockets"
ssh -N -o ExitOnForwardFailure=yes -L "$HOME/.faro-sockets/linux.sock:/home/user/.local/share/faro-desktop/control/control.sock" my-linux-vm
```

In another terminal export `FARO_DESKTOP_SOCKET="$HOME/.faro-sockets/linux.sock"` before `serve` or before generating the plist. Check the session with `faro-server desktop status` using the executable path above. Keep the tunnel running while using the workspace. The guest receives the actions you authorize through the phone or chat.

### A macOS workspace in a VM

On Apple silicon, Faro Server can connect to a **terminal-mac** virtual Mac through a private Unix socket on the host. Set up a dedicated guest using the provider’s first-run flow. Open TerminalMacGuest inside the VM and grant it Screen Recording and Accessibility. Logging out or withdrawing permission stops frame delivery and releases control. The bridge requires Python 3 and the path to the terminal-mac executable. [Guest setup](https://github.com/govijr/terminal-mac#one-time-guest-setup)

```sh
# On the host Mac, substitute your two installation paths.
FARO_RUNTIME="$HOME/Applications/FaroServer"
VM_CLI="$HOME/.local/bin/terminal-mac"
install -d -m 700 "$HOME/.faro-sockets"
"$VM_CLI" up faro --no-view
python3 "$FARO_RUNTIME/faro-guest/macos_guest.py" --terminal-mac "$VM_CLI" \
  --machine faro --socket "$HOME/.faro-sockets/mac.sock"
```

With the bridge running, export `FARO_DESKTOP_SOCKET="$HOME/.faro-sockets/mac.sock"` before launching Faro Server or generating its launchd service. Restart an existing service with the new configuration. On the paired phone, open **Workspace desktop**, take control and use **Find an app** to open Spotlight inside the guest. Save sends ⌘S. Hand control back to Faro from the same chat. To close the workspace, stop the bridge and run `terminal-mac stop faro`.

On a real macOS 27.2.1 guest, we started the helper and verified that Faro returned a setup message and no image while permissions were pending. Repeat the protocol tests for handoff, retry handling and stale frames with `python3 server/scripts/test-macos-guest.py`. Capturing, typing and handing off from a paired phone with guest consent still require a live acceptance test.

### Verify the Mac package

Run `python3 server/scripts/test-macos-server.py /path/to/FaroServer` against the extracted archive to start a temporary launchd service. The test starts ChatGPT sign-in and returns a cancellation to the local port where Faro started it. It then recreates an interruption during key creation, kills the process and checks that the base recovers its identity, its key and the browser callback.

To repeat the mobile test on a private lab network, pass `macos:/absolute/path/to/FaroServer` as the base to `mobile/scripts/test-linux-base.py` or `mobile/scripts/test-android-linux.py` and add `--restart-base`.

After a base restart and 70 seconds in the background, the chat input cleared 1220 ms after activation on a simulated iPhone and 1283 ms after activity resume on an emulated Pixel. Both kept the draft, committed one message in SQLite and observed revocation. In a separate run, the iPhone saved “Faro móvil · árbol y café” in an editor in a Debian guest connected over SSH. The file was read back independently inside the guest. The input cleared 1335 ms after returning from another 70 seconds away and a base restart.

Testing with the desktop panel open revealed that the client closed it when the base disconnected. The interface now retains the panel and unsent text while reconnecting and requests a fresh screen and control state before enabling input. On a simulated 13-inch iPad Pro the chat held the desktop while the base restarted during 70 seconds in Settings. The app returned directly to the editor. After reactivation, the test took control, released it and sent the draft. The input cleared at 1471 ms. SQLite recorded one message and the iPad observed revocation.

On Android 15, the Pixel also returned straight to the editor. The base confirmed the guest session and assigned chat were the same before and after the restart. After activity resume, the test took control, released it and sent the draft. The input cleared at 2042 ms. Add `--desktop-socket PATH` to the Android test to repeat this case.

### Returning to chat with a Mac base

These runs used a simulated iPhone 18 Pro Max on a private lab network. The first measurement starts at app activation and ends when the chat input clears. The second starts when the Mac requests the app launch and ends when an independent query finds the message in SQLite.

| Time in Settings | Base status on return | Chat input cleared | Message observed in the base |
| --- | --- | ---: | ---: |
| 70 s | Restarted while away | 1.29 s | 4.24 s |
| 5 min | Restarted while away | 5.89 s | 8.85 s |
| 70 s | Offline on return. Started after the app showed the outage with the draft intact. | 6.66 and 8.01 s | 7.63 and 8.75 s |

All runs retained the draft, stored one copy in SQLite and delivered revocation to the iPhone. To repeat the second run, add `--background-seconds 300 --restart-base` to the iOS test. Use `--offline-on-return` for the third. A Wi-Fi/cellular handoff on the physical phone is still pending.

If the PC deletes the open chat while the phone is disconnected, a 404 from the same base releases the removed history and lets the current conversation open. Temporary network failures are retried. The interface regression test varies the arrival order of the chat metadata and history.

## Install Faro Server on Debian

Run `dpkg --print-architecture` on the server. Download the matching `amd64` or `arm64` `faro-server` package from the [Faro releases](https://github.com/luumlabs/faro/releases). Check its checksum against that release’s manifest. Open a terminal in a folder containing only packages from that release. Run these commands as the user who will own the base. Node and the private tunnel are included.

```sh
arch=$(dpkg --print-architecture)
sudo apt install ./faro-server_*_"$arch".deb
systemctl --user daemon-reload
systemctl --user enable --now faro-server.service
faro-server status
```

If the network state is `starting`, run `faro-server status` again once the tunnel has started. Open the `authURL` sign-in link in a browser when prompted. When the network state is `running`, run `faro-server pair` in your terminal and scan the QR code in Faro Mobile. The command also prints a code you can paste into the app. To start the base at boot before anyone logs in, an administrator can run `sudo loginctl enable-linger "$USER"`. After upgrading, run `systemctl --user daemon-reload` and `systemctl --user restart faro-server.service`. Before uninstalling, run `systemctl --user disable --now faro-server.service`. If the base stops answering three checks in a row (one a minute), it restarts by itself. The owner’s data and key live in their home directory.

With **Settings › You › Language › Automatic**, the base uses its Linux environment’s language preferences and the region from `LC_TIME` for dates and numbers. Choosing Spanish or English in Faro also sets the language on the paired mobile app. The bundled Compose configuration takes language and region from the environment where you run it. To apply an environment change, restart the Debian user service or run `docker compose up -d` again with your Compose file.

### Build the packages from source

From the repository root on Debian 12 or later with Docker Buildx, this command writes both packages to `server/build/deb`. Maintainers can also enable `debian_packages` in the manual `CI` workflow in GitHub Actions. It builds, installs and tests each architecture and retains its packages and checksums for seven days. The candidate version identifies the workflow run and attempt.

```sh
arch=$(dpkg --print-architecture)
docker buildx build --platform "linux/$arch" --target deb --output type=local,dest=server/build/deb -f server/deploy/Dockerfile .
```

Use the `release-deb` target for a public Debian download. It builds Node 26.13.0 from verified source for the chosen architecture, tests the SQLite ABI and installs the OpenSSL assembly credits in `/opt/faro/OPENSSL-NOTICE` beside `Node-LICENSE`. The `deb` target produces a development package with the official image’s runtime. The two builds have distinct Debian versions. Both install the Debian image converter so chat can read HEIC and HEIF photos from a phone. The accompanying `Node-LICENSE` preserves the original Node license and the notices from bundled JavaScript. Packaging checks that the relocated addresses appear only in the notices.

```sh
arch=$(dpkg --print-architecture)
docker buildx build --platform "linux/$arch" --target release-deb \
  --output type=local,dest=server/build/release -f server/deploy/Dockerfile .
```

The initial Node build uses three parallel jobs. Set `--build-arg FARO_NODE_JOBS=2` to reduce memory consumption. To reuse the same runtime across Faro releases, export the `release-node` target with `--output type=local,dest=server/build/runtime-$arch` and supply `--build-context release-node=server/build/runtime-$arch` when building `release-deb`. Packaging rechecks the architecture, version and notices.


## Pair from the Debian desktop

On Ubuntu with AppArmor 4, the desktop package includes a profile for `/usr/bin/faro-base`. WebKit uses it to sandbox the chat.

On a desktop PC, install the **Faro Base** window alongside the server. Run this in the directory containing the packages for this version:

```sh
sudo apt install ./faro-server_*_"$(dpkg --print-architecture)".deb ./faro-base-desktop_*_"$(dpkg --print-architecture)".deb
```

1. Open **Faro Base** in the applications menu and choose **Start Faro at sign-in**. Your user service keeps the base running when you close the window.
2. To chat on this PC, choose **Open Faro**. On first use, choose a model for your base. Local chat works before signing in to Tailscale. To connect a mobile device, choose **Connect to Tailscale** and sign in with the account you use on your iPhone, iPad or Android. The window detects when your network is ready.
3. Choose **Pair a device** and scan the QR from Faro Mobile. You can also copy the code and paste it on your phone. The window hides the QR when it expires or detects a newly paired device.
4. To withdraw access, choose **Remove** beside the device name and confirm. The chat stays on your PC.

The local window runs on X11 and Wayland. On a Wayland desktop, install both Debian packages. After upgrading a running base, finish the current turn and run `systemctl --user daemon-reload` followed by `systemctl --user restart faro-server`.

### Share a monitor from a Linux PC

1. Open **Faro Base** on the PC and choose **Share this screen**. Allow remote interaction in the system dialog. On GNOME, choose your monitor there. On Plasma with several monitors, Faro displays a local preview of each one. Choose the screen you want to share. On desktops that offer clipboard access, pasting replaces the contents of the PC clipboard.
2. On the phone, open **Workspace desktop** in a chat. Choose **Take control** to interact yourself or **Give control to Faro** for this chat. Keyboard shortcuts and pasted text go to the application with focus. Select **Paste into a terminal** for Ctrl+Shift+V.
3. Choose **Stop sharing** on the PC or close Faro Base to end the grant. Start sharing again if you change the monitor configuration. An explicit `FARO_DESKTOP_SOCKET` for an isolated desktop takes precedence. Headless installations can use the dedicated desktop described below.

In a nested Debian GNOME session, a GTK editor received uppercase letters, accented text and an emoji unchanged. A repeated input ID inserted the text once. Canceling the dialog or omitting input permission kept control closed. The installed server returned HTTP 412 before permission and after a login-session lock. Its owner API verified a click, two lines of Unicode, one duplicate and one rejected stale frame. On KDE Plasma 6.3.6 with OpenGL, the operator selected between two virtual monitors at 100% and 150% scale. An edge click and a keystroke reached each window. Faro checks the actual pointer position before a button press or scroll. This Plasma version supports single keys and shortcuts. Pasting requires a portal that supports the clipboard. Physical monitor hotplug remains to be tested. [RemoteDesktop portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html) · [Clipboard portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Clipboard.html)

A simulated iPad and an Android emulator pasted accented text and an emoji into a GTK editor on the shared monitor and handed control to the chat. After returning from Settings, each recovered the same desktop and draft. SQLite contained one copy of each message. To repeat this test, use a disposable display, grant remote control and clipboard access in its local dialog, and focus an editor that mirrors its buffer into an empty file. Pass `--desktop-socket SOCKET_PATH --shared-editor FILE_PATH` to the iOS or Android driver. When WirePlumber was stopped in that session, the base window explained the video failure, remained responsive and kept remote control closed.

The Debian 13 graphical test started the user service from a clean state, decoded the QR from the window pixels and checked the copy button. A simulated iPhone paired with that code, recovered its draft after 70 seconds in the background and a server restart, and sent a single message. The test cancelled one removal before confirming a second and verifying it on the phone. To repeat the flow, install `xvfb xauth dbus-x11 python3-pil zbar-tools` on the test Linux host and add `--base-window --restart-base` to the iOS client test command.

The chat window loads the same interface as the phone from files installed on the PC. It keeps a draft while its base restarts. Decisions that require identity verification can be approved from a paired mobile device.

Using macOS WebKit, the shared chat test found a previously paired Android in Settings. With that window open, it simulated signing in to Tailscale, checked that the QR changed when the base address changed, and verified that signing out removed the QR. It also restarted the base with a draft open and checked SQLite for a single sent message and the local test model’s reply. To check the installed Debian graphical package separately, run this on a test desktop with local port 11434 free and both packages installed.

```sh
GTK_A11Y=none GDK_BACKEND=x11 GSK_RENDERER=cairo dbus-run-session -- xvfb-run -a /usr/bin/python3 mobile/scripts/test-linux-chat.py
```

## Run Faro Server from source

The server in this PR can start without a graphical session. On a Linux development machine with the project dependencies and the compiled tunnel, run these commands at the repository root. Use `amd64` in place of `arm64` when appropriate.

```sh
npm ci
npm run build -w server
export FARO_TSNET_BIN="$PWD/native/tsnet/bin/linux-arm64/faro-tsnet"
node server/dist/faro-server.js serve
```

From a second terminal under the same account, run `node server/dist/faro-server.js status` for the private network state and sign-in link. After connecting, `pair` displays a short-lived code for the phone. Use `devices` to list paired devices and `revoke <id>` to revoke one. These commands use a private Unix socket. The HTTP API listens on loopback.

New installations keep their data in `$XDG_DATA_HOME/faro` (default `~/.local/share/faro`). The encrypted credential store uses a key in `$XDG_CONFIG_HOME/faro/server.key` (default `~/.config/faro/server.key`). Keep a private backup of the key separately from the data backup. An existing 32-byte key can be supplied through `FARO_SERVER_KEY_FILE`. If you already use the development server with plaintext credentials, choose another `FARO_DATA_DIR` for this service.

On Debian 13 arm64 we verified fresh startup, stable base identity after both graceful and abrupt shutdowns, exclusion of a second instance and rejection of an unauthenticated request. The amd64 package installed on a clean Debian 12 userspace under QEMU and the bundled runtime served the owner commands as a regular user. On Debian 13 arm64 the packaged systemd service restarted automatically after its main process was killed and recovered the same identity. The OCI lifecycle test passed on native arm64 and emulated amd64. Each image ran without root or published ports, with a read-only root filesystem. The test committed a chat fixture to SQLite, killed and replaced the container, then archived the stopped data and key volumes separately and restored them to empty volumes. Both recoveries preserved the message, base ID and key. To repeat with a locally built image, run `bash server/scripts/test-oci.sh IMAGE linux/amd64` or use `linux/arm64`. Pairing a physical phone with the Linux base remains pending.

### Start the base with Docker Compose

From the repository root, build and start the image with Docker Compose on your Linux container engine. Two named volumes persist the service data and credential key separately.

```sh
docker compose -f server/deploy/compose.yaml up --build -d
docker compose -f server/deploy/compose.yaml exec faro faro-server status
docker compose -f server/deploy/compose.yaml exec faro faro-server pair
```

Use the sign-in link from `status` to connect the private network before requesting a code with `pair`. The health check measures local service availability, including while waiting for sign-in. To stop it and retain both volumes, run `docker compose -f server/deploy/compose.yaml down`.

### Install the prebuilt images

Use `faro-contenedores-linux-amd64.tar` for a 64-bit Intel or AMD Docker engine, or `faro-contenedores-linux-arm64.tar` for an ARM64 engine, including Linux containers on an Apple silicon Mac. Extract the archive, then enter the folder containing `imagenes.tar.gz`. Start the base from the terminal with Docker Compose v2.

```sh
docker load -i imagenes.tar.gz
docker compose up -d --no-build --pull never --wait
docker compose exec faro faro-server status
```

Open the Tailscale sign-in link. Once the base is connected, run `docker compose exec faro faro-server pair`. To add the isolated Linux desktop to the same base, run `docker compose -f compose.yaml -f compose.desktop.yaml up -d --no-build --pull never --wait` in that directory. Keep the same Compose project name on each upgrade to reuse your volumes. If you have an existing project with a different name, identify it with `docker compose ls` and add `-p NAME` to the Compose commands.

## Use the Linux desktop from a phone or terminal

From the repository root, start both services on a Linux container engine. On a Mac, use an engine that runs Linux containers. The guest includes an editor, file manager and terminal. Its home directory, the base conversations and the base keys have separate volumes.

```sh
desktop_compose() { docker compose -f server/deploy/compose.yaml -f server/deploy/compose.desktop.yaml "$@"; }
desktop_compose up --build -d
desktop_compose exec faro faro-server status
desktop_compose exec faro faro-server desktop status
```

Sign in to the base’s private network and pair the phone. In a chat, open **Linux desktop**. **Take control** lets you tap the image and type into the active window. **Give Faro control** assigns the desktop to the agent in that chat. You can watch it work and take control back. Other chats see that the desktop is busy. If the phone spends 15 minutes without viewing the desktop or sending input, control returns to the base owner. From the terminal, the owner can also reclaim it with `desktop_compose exec faro faro-server desktop take`.

To save a screenshot to a new file on the Docker host, run the following commands. The first writes a JPEG inside the container and prints the session and frame ID. To send an input with `desktop act`, pass JSON on stdin containing `session`, `frame`, a unique `id` and an `action` such as `{"kind":"open","app":"editor"}`. Observe again after every input. A control change or guest restart invalidates the previous frame.

```sh
desktop_compose exec -T faro faro-server desktop observe /tmp/desktop.jpg
desktop_compose cp faro:/tmp/desktop.jpg ./desktop.jpg
```

Run `desktop_compose down` to stop both services and preserve the volumes. The guest uses a virtual display with no published VNC port. Graphical processes run as a dedicated user without network access, and the base receives access to the control socket. Host files and base keys stay outside the guest. People and agents who take control in succession share that guest’s windows and files.

### Add the desktop to the Debian package

Use the Linux account that runs the Faro service. From the repository root, run the following commands.

```sh
export FARO_DESKTOP_UID="$(id -u)" FARO_DESKTOP_GID="$(id -g)"
export FARO_DESKTOP_DIR="$HOME/.local/share/faro-desktop"
install -d -m 700 "$FARO_DESKTOP_DIR" "$FARO_DESKTOP_DIR/control" "$FARO_DESKTOP_DIR/home"
docker compose -f server/deploy/desktop.host.yaml up --build -d
systemctl --user edit faro-server.service
```

Add the following service override. Adjust the path if you chose a different directory. Then run `systemctl --user restart faro-server.service` and `faro-server desktop status`.

```ini
[Service]
Environment=FARO_DESKTOP_SOCKET=%h/.local/share/faro-desktop/control/control.sock
```

### Desktop verification

On native Debian arm64 and emulated amd64, the owner CLI opened a real editor, wrote accented text, resized the display and saved the file once across a duplicate request. Restarting the guest kept its files. Recreating only the guest home preserved the base identity and the test chat in SQLite. The integration also exercised the actual agent tools, a second device and a different chat, expired mobile control and omitted identical JPEGs. To repeat with your own locally built images, run `python3 server/scripts/test-desktop.py SERVER_IMAGE DESKTOP_IMAGE --platform linux/arm64` or select `linux/amd64`.

A simulated iPhone 18 Pro Max and 13-inch iPad Pro opened the guest, typed “Faro móvil · árbol y café”, saved the file in Documents and handed control to Faro and back. Debian independently read the saved text. After 70 seconds in Settings, the same draft was sent exactly once. From the UIKit activation event to the composer clearing took 1394 ms on iPhone and 1194 ms on iPad, including a base restart during the iPad test. For this flow add `--desktop-socket PATH --desktop-documents DIRECTORY` to the mobile test below, pointing only at a disposable guest. The optional `--desktop-screenshot NEW.png` captures the actual simulator display.

## Test the iOS client against a Linux base

Fresh iPhone 18 Pro Max and 13-inch iPad Pro simulators running iOS 27.2 paired with the Faro Server Debian package on arm64 Debian 13. Each app redeemed a one-time code from its pairing screen. The peers used Faro's tunnel with a local test coordinator and relay. With an unsent draft in the chat, Settings took the foreground for 70 seconds. Both clients returned to the draft. In two runs per device, the times from UIKit's return notification until the composer cleared were 877 and 108 ms on iPhone and 829 and 2319 ms on iPad. An independent SQLite check found exactly one user message with the test text. Revocation from Debian returned each client to the pairing screen.

To repeat, use a Mac with Xcode and Faro Mobile's build dependencies and an SSH-accessible Linux machine with the Debian package installed. The driver creates a new simulator of the chosen model, temporary server data and two loopback forwards. It removes them afterwards.

```sh
python3 mobile/scripts/test-linux-base.py LINUX_SSH_HOST SIMULATOR_TEMPLATE_UDID --branch-screenshot ramas.png
```

Add `--restart-base` to restart the Faro Server process while the app spends 70 seconds in the background. In this run on the simulated iPhone, the base retained its identity and the phone recovered the same draft. The composer cleared 92 ms after returning, SQLite stored the message once, and the client received the revocation.

### Repeat on a physical iPhone

1. Start a test Linux base. Open the link from `faro-server status` and check the machine name before connecting it in Tailscale. Wait for the same command to report `running`.
2. Run `faro-server pair` and scan the code from the test app. On a fresh installation the iPhone also asks you to sign in to Tailscale. Use the same account and return to Faro. Check that `faro-server devices` lists the test phone.
3. Write a unique draft in the chat. Go to the iPhone Home Screen and leave Faro in the background for 70 seconds. Reopen Faro, check that the same chat and draft are visible, and send the draft once. Reopen the chat and check that the text appears exactly once.
4. Repeat with a different draft. This time switch from Wi-Fi to cellular while Faro is in the background and check the same results. Record the model, client and base versions, network used on each run, and time until you could send. If the connection fails, record whether you had to tap “Retry.”
5. On the base, run `faro-server revoke` followed by the test device ID. Check that the client returns to pairing and the base still holds the message.

When Xcode reaches the iPhone over Wi-Fi, switching that radio off also disconnects the Mac’s test session. Leave Faro running on the phone and verify delivery on the base. The device’s `resumed` line in the base log records seconds away, milliseconds until socket authentication and the attempt count. Independently count rows for the control text with source `iphone` in the test base’s `messages` table. Repeat the query after synchronization. Exactly one row should remain. Measure when the composer becomes writable on the phone.

## Build and verify Faro on Android

The Android client is the free GitHub edition. It needs a running Faro base. The native client has been tested with both a packaged Debian base and the native macOS server on private test networks. Keep the base online, open Faro and scan or paste the base’s code. On Linux, run `faro-server status` to sign in to the private network and `faro-server pair` to generate the code. Use the same Tailscale account on both devices.

Build on macOS or Linux with the Node version from `.nvmrc`, JDK 21, the Go version from `native/tsnet/go.mod`, Android SDK platform 36, build tools 36.0.0 and NDK 27.3.13750724. Set `JAVA_HOME` and `ANDROID_HOME`. From the repository root run:

```sh
npm ci
npm run build:android -w mobile -- debug
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

The debug APK installs as `com.faro.mobile.debug`. The release application ID is `com.faro.mobile`. Release builds include arm64-v8a, armeabi-v7a and x86_64. Android 7.0 (API 24) is the minimum. On Android 7–10, signing an approval requires an enrolled strong biometric. On Android 11 or later, the system can also use the device credential. Android Keystore holds the approval key and encrypts the pairing record.

On Android, each question keeps its own buttons when another question arrives with similar choices. Private questions open inside Faro. Immediate notices use the normal notification permission. When the base syncs a reminder without exact-alarm access, Android may adjust its delivery time. Add `--check-notices` to the emulator test to verify the system actions for two questions and a private notice. The same test edits, reschedules and cancels a reminder on the base and checks the pending notifications registered with Android after each change.

Before signing a new release, increase `faroVersionCode` in `mobile/android/gradle.properties`. The version name comes from `mobile/package.json`. Supply `FARO_ANDROID_KEYSTORE`, `FARO_ANDROID_KEY_ALIAS`, `FARO_ANDROID_STORE_PASSWORD` and `FARO_ANDROID_KEY_PASSWORD` through the release environment. Keep the signing key and its recovery copy private. [Android versioning](https://developer.android.com/studio/publish/versioning) · [App signing](https://developer.android.com/studio/publish/app-signing)

```sh
npm run build:android -w mobile -- release
python3 mobile/scripts/package-android.py mobile/android/app/build/outputs/apk/release/app-release.apk \
  dist/android --previous /path/to/last/Faro-Android.apk
```

Use the official APK already installed by users as the reference. For the first release, replace `--previous …` with `--first-certificate SHA256_FINGERPRINT` using the fingerprint from your public distribution certificate. Staging verifies the app ID, signature, increasing version code, alignment and all three architectures. It writes the APK and `SHA256SUMS` into a new directory. Use the bilingual `RELEASE.md` for the GitHub release notes. It explains the base requirement and how to update the installation that holds the user's keys.

To rehearse with disposable keys, build two unsigned release APKs with increasing version codes and run `python3 mobile/scripts/test-android-release.py PREVIOUS.apk NEW.apk`. Add `--serial emulator-PORT` to check Android retains the camera grant and rejects a different signer and a downgrade. To exercise chat and client keys, install the previous debug APK and add `--upgrade-apk NEW-DEBUG.apk --check-approval` to the pairing test below.

**Verified on a Pixel emulator running Android 15.** Pairing, cancellation of a system approval, a PIN-confirmed signature verified against the key registered on Debian, and rejection of a changed message all passed. After 70 seconds in Settings, the draft survived and exactly one message reached SQLite. Revoking the phone on the base removed its local pairing. The repeat took 784 ms from Android’s activity resume until the chat input cleared, or 933 ms from the host’s launch request. An earlier run took 14.37 seconds from the launch request during concurrent builds. With Debian restarted while the app was in the background, the device kept its pairing and draft, and cleared the input 2263 ms after resume. Add `--restart-base` to exercise that case. The same emulator paired with a native macOS test base. After 70 seconds away, the input cleared 1027 ms after Android resumed. SQLite held a single message and revocation reached the Pixel. These measurements used private lab networks. Physical Android, Wi-Fi/cellular handoff, closed-app delivery of newly arriving notifications and upgrades signed with the distribution key remain release checks.

A separate run installed the debug APK with version code 2 over a paired code 1 installation. The new process reopened the same chat with its history and draft, signed an approval with the original key and sent the retained text. The base kept one device and one copy of each message, including after revocation. From the request to reopen the app to observing the first message in SQLite took 9.17 s in this run and 1.66 s in a repeat with code 2 already installed. Both runs restarted the base during 70 seconds in the background. On the release variant, a separate test used disposable signing keys. Android preserved the app UID and camera permission, refused an update signed by another key and a downgrade, and showed the Mac/Linux base requirement and pairing command on the first screen.

To repeat, unlock the disposable emulator, install an unpaired debug APK and run `python3 mobile/scripts/test-android-linux.py HOST emulator-PORT --ssh-config SSH_CONFIG --check-approval`. Supply the emulator-only PIN through `FARO_QA_EMULATOR_PIN`. With `--base-window --restart-base` the test reads the QR from the Debian window, restarts the server while Android is in Settings, and removes access from the window. Add `--screenshot PATH` to retain the paired chat screen. Android storage instrumentation also verifies that copying encrypted bytes under a different item name fails authentication.

On a fresh Pixel 7 emulator, the test read the QR from the Debian window, cancelled one approval and confirmed another with the system PIN. After 70 seconds away and a Debian restart, 1281 ms elapsed between the activity resuming and the input clearing. SQLite contained the message once, and removing the device from the PC window revoked access on Android.

## What someone downloading Faro Mobile sees

Explain the base requirement before installation. Keep setup help, initial pairing and purchase restoration available before starting a trial. After a successful connection, let the person choose when to start the week. The following copy assumes Linux has passed acceptance.

| Surface | Copy or content |
| --- | --- |
| First iPhone and iPad App Store screenshot | “You need a Faro base on your Mac, Linux PC or server.” Show the real connection screen and where to find the pairing code on the base. |
| Opening of the store description | “Connect your iPhone or iPad to your own Faro base. Test your connection and use Faro free for seven days. A one-time lifetime purchase then supports development.” Use the localized price where appropriate. |
| Second and third screenshots | Show the same chat after returning to the app and the connected base’s Logbook. Identify actions that require a compatible desktop. |
| First launch in any channel | Name supported bases and show where to find the code. Offer “I have a base” and “Set up my base.” Linux users can copy their code from the terminal. |
| Trial start and expiry | “Start your seven free days. Afterward, unlock Faro Mobile for life with one payment of [localized price] to support the project.” Display the expiry date, which access ends, “Buy for life” and “Restore purchase.” |
| GitHub README and each download | Lead with the base requirement. Explain indefinite free use on iOS/iPadOS and Android. Link signing, install, upgrade and compatibility instructions. |

The listing for this branch describes the bases tested in the lab. Verify every advertised base on physical hardware before submitting the listing. Put the compatible bases and setup instructions before the mobile artifact in each GitHub release.

The draft listing names the required base in the first line and explains what the week is for and what the lifetime purchase unlocks afterward. The purchase screen shows the local price. Before submission, verify the shipping binary implements those terms and someone outside the project can obtain the free GitHub edition. [English listing](../mobile/store/en-US/description.txt) · [Spanish listing](../mobile/store/es-ES/description.txt)

**Screenshots from this PR.** These are first-launch captures from iOS 27.2 simulators before pairing. The first screen names the Mac or Linux base requirement and where to get its code. [Medium iPhone](capturas-mobile/iphone-mediano-base-en.png) · [Large iPhone](capturas-mobile/iphone-base-en.png) · [13-inch iPad](capturas-mobile/ipad-base-en.png)

The device build embeds TailscaleKit, including WireGuard in Go. Before TestFlight or App Review, the publisher answers the encryption questions in App Store Connect for the territories selected. The build leaves the determination open so Apple can request the applicable documentation. Record the outcome in the publisher’s account. [Apple’s export compliance workflow](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/)

### Seven days and one lifetime purchase

This PR implements StoreKit 2 in the store client. The App Store edition is planned as a free download with two non-consumables. The zero-price product is named `7-day Trial`. The second unlocks the mobile client for life at a reference price of **4.99**. Display the currency and amount from StoreKit. The trial expires without an automatic charge. A person who wishes to continue confirms the purchase. Keep pairing, help and restoration available, handle refunds and leave chat history on the base. Restore across iPhone and iPad under the same purchasing Apple account. [Apple Review Guidelines section 3.1.1](https://developer.apple.com/app-store/review/guidelines/#in-app-purchase) · [StoreKit entitlements](https://developer.apple.com/documentation/storekit/transaction/currententitlements)

The product identifiers are `faro.mobile.trial7` and `faro.mobile.lifetime`. The client checks that the trial is free and both products are non-consumables. The original purchase date in the verified transaction sets the deadline. Pending purchases preserve existing access. Refunding a lifetime purchase restores any remaining trial time. The GitHub build uses the `github` channel. A production archive selects `app-store` and checks the channel in both the app and its notification extension.

Xcode supplies a local catalogue before the products are registered in App Store Connect. With the mobile build dependencies and TailscaleKit in place, use an available simulator’s UDID to select the model. The script creates and removes a separate simulator.

```sh
xcrun simctl list devices available
bash mobile/scripts/test-store-ios.sh "$SIMULATOR_UDID"
```

Uninstalling Faro on our simulator reduced the local Xcode store’s transaction count from one to zero. Xcode tests cover restoring an existing receipt and preserving its original date. Publication still requires configuring both products in App Store Connect, a Sandbox reinstall and a second device using the same purchasing account, switching bases and Apple review. Match the listing, screenshots and localized price to the submitted binary. Provide App Review with a working demo base, sample data and pairing instructions.

### GitHub and signing

The free iPhone and iPad release notes for this branch can open with the following text.

> To use Faro on your iPhone or iPad, you need your own base, running and reachable. Install Faro on an Apple silicon Mac or Faro Server on a Linux PC or server. Scan the code from the base to connect your mobile device. This GitHub edition is free indefinitely. You can build and sign it with your Apple account. [Install the client](building.md) · [Choose and connect a base](plataformas.md)

When publishing a release, link the guide at its tag and list the bases supported by that version.

- **iPhone and iPad.** Publish tagged source and free instructions for signing in Xcode. Test any re-signable IPA from an independent account. Free accounts require provisioning renewal and may lack background notification capabilities. Verify normal foreground operation and reconnection. The GitHub build has indefinite use without StoreKit trial enforcement. [Apple membership comparison](https://developer.apple.com/support/compare-memberships/)
- **Android.** Distribute a free signed APK exclusively via GitHub Releases. Publish the certificate fingerprint, SHA-256 and version. Maintain the signing key and recovery copy, package identity and increasing `versionCode`. Check developer registration for each market and test updating over the previous APK. [Android signing](https://developer.android.com/studio/publish/app-signing) · [Alternative distribution](https://developer.android.com/distribute/marketing-tools/alternative-distribution)
- **Public access.** Verify anonymous access to source, tag and artifacts before announcing downloads. Check redistribution rights, contributions and bundled licenses. Exclude personal development profiles, device identifiers and keys. Explain the free edition in project documentation and review store-facing informational copy against the rules for each storefront. [Faro license](../LICENSE.md) · [Contribution terms](../CONTRIBUTING.md)

For a free iPhone/iPad download, run `mobile/scripts/build-ios.sh --sideload`. The output is `mobile/build/Faro-Mobile-GitHub.ipa`. Sign the IPA with your own Apple account. This edition uses local notifications and refreshes when reopened. APNs requires the separately signed push configuration.
