<p align="right"><b>English</b> · <a href="mobile-source.es.md">Español</a></p>

# Build Faro Mobile from GitHub

You can build the Android, iPhone and iPad clients from this repository. To chat, pair the client with your own Faro base on Mac or Linux. Published downloads are listed on the [releases page](https://github.com/luumlabs/faro/releases).

## Set up dependencies

Use Node 26.13.0 and npm 11.20.0 in a fresh checkout. From the repository root, run the following command.

```sh
npm run setup
```

Setup resolves packages at the pinned registry date and verifies the lock digest before installing them. You can run it again. Preserve local changes to an existing lock before returning to a clean checkout.

## Android

The build was tested with JDK 21, Go 1.27.4, Android SDK 36, Build Tools 36.0.0 and NDK 27.3.13750724. Set `JAVA_HOME` and `ANDROID_HOME` and put `go` on your `PATH`. On Linux or macOS, run the following command.

```sh
bash mobile/scripts/build-android.sh debug
```

Find the APK at `mobile/android/app/build/outputs/apk/debug/app-debug.apk`. The first build downloads Go and Gradle dependencies. Keep the signing key to upgrade an installation and retain its pairing. The debug APK uses your local development key. Official GitHub packages use a separate distribution key.

## iPhone and iPad

On an Apple silicon Mac, use Xcode with the iPhone SDK and Go 1.27.4. In a fresh checkout, link your Go installation and build the framework from the pinned source.

```sh
mkdir -p .toolchain
ln -s "$(go env GOROOT)" .toolchain/go
GOPROXY=https://proxy.golang.org bash native/ios/build-tailscalekit.sh
bash mobile/scripts/build-ios.sh --sideload
```

The resulting `mobile/build/Faro-Mobile-GitHub.ipa` can be signed with your own account and installed on an iPhone or iPad. The GitHub edition remains free. The archive includes license notices for the interface and the native tunnel.

## Base network tunnel

If you already have a Faro base running on Mac or Linux, you can pair the mobile app with it. A fresh base installation still needs server components awaiting publication in this repository. The base network tunnel can already be built here.

On Linux or macOS with Go 1.27.4 and Python 3, choose the base architecture. These commands prepare the compiler and build both executables.

```sh
mkdir -p .toolchain
test -e .toolchain/go || ln -s "$(go env GOROOT)" .toolchain/go
GOPROXY=https://proxy.golang.org bash native/tsnet/build.sh linux/amd64
GOPROXY=https://proxy.golang.org bash native/tsnet/build.sh linux/arm64
```

The files are written to `native/tsnet/bin/linux-amd64/faro-tsnet` and `native/tsnet/bin/linux-arm64/faro-tsnet`. Both builds matched the executables in their Faro Server images byte-for-byte.
