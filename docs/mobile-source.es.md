<p align="right"><a href="mobile-source.md">English</a> · <b>Español</b></p>

# Compilar Faro Mobile desde GitHub

Faro Mobile para Android, iPhone y iPad se puede compilar desde este repositorio. Para chatear hace falta emparejarlo con una base Faro propia en Mac o Linux. Los archivos que ya se pueden descargar están en la [página de versiones](https://github.com/luumlabs/faro/releases).

## Preparar las dependencias

En una copia nueva del repositorio, usa Node 26.13.0 y npm 11.20.0. Desde la raíz ejecuta el siguiente comando.

```sh
npm run setup
```

El comando reconstruye la lista de paquetes a la fecha fijada y verifica su huella antes de instalarlos. Se puede repetir. Si ya hay un archivo de dependencias modificado, conserva tus cambios antes de volver a una copia limpia.

## Android

La compilación se probó con JDK 21, Go 1.27.4, Android SDK 36, Build Tools 36.0.0 y NDK 27.3.13750724. Define `JAVA_HOME` y `ANDROID_HOME` y asegúrate de que `go` está en el `PATH`. En Linux o macOS ejecuta el siguiente comando.

```sh
bash mobile/scripts/build-android.sh debug
```

El APK queda en `mobile/android/app/build/outputs/apk/debug/app-debug.apk`. La primera compilación descarga las dependencias de Go y Gradle. Conserva la misma clave si quieres actualizar una instalación y mantener su emparejamiento. El APK de depuración lleva la clave de desarrollo local. Los paquetes oficiales de GitHub tienen una firma de distribución distinta.

## iPhone y iPad

En un Mac con Apple silicon, usa Xcode con el SDK de iPhone y Go 1.27.4. En una copia nueva, enlaza tu instalación de Go y compila el framework desde su código fijado.

```sh
mkdir -p .toolchain
ln -s "$(go env GOROOT)" .toolchain/go
GOPROXY=https://proxy.golang.org bash native/ios/build-tailscalekit.sh
bash mobile/scripts/build-ios.sh --sideload
```

El resultado es `mobile/build/Faro-Mobile-GitHub.ipa`, para firmarlo con tu propia cuenta e instalarlo en un iPhone o iPad. La edición GitHub conserva el acceso gratuito. El archivo incluye los avisos de dependencias de la interfaz y del túnel.

## Túnel de la base

Si ya tienes una base Faro en Mac o Linux, puedes emparejar el móvil con ella. Para instalar una base nueva desde cero todavía faltan componentes del servidor en este repositorio. El túnel de red de la base sí se puede compilar desde aquí.

En Linux o macOS, con Go 1.27.4 y Python 3, elige la arquitectura de la base. Estos comandos preparan el compilador y generan los dos ejecutables.

```sh
mkdir -p .toolchain
test -e .toolchain/go || ln -s "$(go env GOROOT)" .toolchain/go
GOPROXY=https://proxy.golang.org bash native/tsnet/build.sh linux/amd64
GOPROXY=https://proxy.golang.org bash native/tsnet/build.sh linux/arm64
```

Los archivos quedan en `native/tsnet/bin/linux-amd64/faro-tsnet` y `native/tsnet/bin/linux-arm64/faro-tsnet`. Ambas compilaciones se cotejaron byte por byte con sus imágenes de Faro Server.
