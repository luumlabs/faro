<p align="right"><a href="building.md">English</a> · <b>Español</b></p>

# Compilar desde el código

## Qué necesitas

- Una Mac con Apple silicon y **macOS 15.6 o posterior** para compilar (es lo que pide Xcode 26). El `Faro.app` que
  compiles funciona en macOS 14 o posterior.
- **Xcode 26 o posterior** (probado con Xcode 27; Xcode 26 debería bastar), elegido con
  `sudo xcode-select -s /Applications/Xcode.app`. Los componentes nativos necesitan Swift 6.2, y la app de iPhone y
  iPad necesita el propio Xcode.
- **Node 26** con su npm (`.nvmrc` dice 26), de [nodejs.org](https://nodejs.org) o con nvm o fnm. El servidor ejecuta
  su TypeScript directamente con Node y usa `node:sqlite`.
- git y python3 (python3 viene con las herramientas de línea de comandos de Xcode).
- **Go 1.27.3 o posterior**, guardado dentro del proyecto en `.toolchain/go`, para el túnel privado (abajo).
- La primera compilación descarga los paquetes de npm, Electron y los módulos de Go. La compilación para iOS también descarga libtailscale de Tailscale y los paquetes Swift de Capacitor. Faro incluye la extensión de Proton Pass revisada en `desktop/third-party/proton-pass-1.43.0.zip`. La compilación verifica el archivo, la identidad de la extensión y todos los archivos extraídos. También puedes proporcionar el CRX original revisado con `FARO_PASS_CRX`. La licencia GPL se incluye con la extensión. [Código fuente de Proton](https://github.com/ProtonMail/WebClients/tree/proton-pass%401.43.0/applications/pass-extension)
- Un modelo: una llave de API de cualquiera de los proveedores de [Elegir un modelo](../README.es.md#elegir-un-modelo),
  un plan de ChatGPT o un modelo en tu Mac.

## La app de la Mac

Ejecuta estos comandos desde la raíz de tu copia de Faro. El repositorio tiene todo aquello con lo que se compila la app de la Mac, incluidos `desktop/scripts/assemble-mac.sh` y `native/tsnet/build.sh`. Lo que se puede descargar está en la [página de versiones](https://github.com/luumlabs/faro/releases).

```bash
npm ci

# Go para el túnel privado, guardado dentro del proyecto (el archivo darwin-arm64 de https://go.dev/dl/)
mkdir -p .toolchain
tar -xzf ~/Downloads/go1.27.*.darwin-arm64.tar.gz -C .toolchain
# o, con un Go 1.27.3 o posterior ya instalado: ln -s "$(go env GOROOT)" .toolchain/go
GOPROXY= native/tsnet/build.sh     # la primera vez: descarga los módulos de Go; después compila sin red

npm run app                        # compila la interfaz y abre Faro en Electron, para desarrollar
```

En desarrollo, Faro usa el Node que ejecutó npm (también con nvm/fnm). Para elegir otro Node 26 o posterior, ejecuta `FARO_NODE=/ruta/absoluta/a/node npm run app`. La app empaquetada siempre usa su propio Node.

La app instalada usa el puerto local 47820. Si Faro sigue abierto en otra cuenta de macOS, o si otro programa ocupa ese puerto, Faro explica el conflicto al arrancar. Cierra esa otra copia o libera el puerto antes de reintentar. Por ahora no se admiten copias simultáneas en distintas cuentas de macOS.

La primera vez, Faro te pregunta cómo llamarte y con qué modelo pensar. Se queda en la barra de menús.

`npm run app` es para desarrollar. Sus llaves y lo que guardes en el Cofre quedan en un archivo sin cifrar, y los
componentes nativos que aún no compilaste no están disponibles (Faro arranca sin ellos). Arráncalo con
`FARO_IMPORT_ENV_KEYS=1` para tomar las llaves de `DEEPSEEK_API_KEY`, `VENICE_API_KEY`, `OPENAI_API_KEY`,
`OPENROUTER_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`, `OPENCODE_API_KEY` o `FARO_ANTHROPIC_API_KEY`.

### Para el día a día

[Descarga la app firmada](../README.es.md#conseguir-faro), o compila tú la app instalable. La compilación hace los componentes
nativos que le falten, y la app lleva dentro su propio Node y npm, así que la Mac no necesita nada más instalado para
usarla:

```bash
npm run pack -w desktop            # → desktop/release/Faro.app
```

Arrastra `desktop/release/Faro.app` a *Aplicaciones*. Con un certificado de firma de Apple en tu llavero (un
certificado Apple Development, que una cuenta gratuita de Apple consigue en *Xcode › Settings › Accounts*, o un
Developer ID), la app se firma con el *hardened runtime* y macOS recuerda sus permisos entre una compilación y otra. Sin
certificado se firma *ad hoc*: macOS vuelve a pedir sus permisos después de cada compilación, y queda fuera el trabajo
con la pantalla bloqueada (que necesita una firma de verdad). Las copias que compilas tú buscan versiones nuevas, pero
no pueden instalar las firmadas: trae los cambios y vuelve a compilar.

Cada compilación lleva su propio número de build: el minuto UTC en que se hizo (`scripts/build-number.sh`, por ejemplo
`2601011200`), así que una posterior siempre lleva el mayor. `FARO_BUILD` fija otro.

La primera vez, Faro te ofrece mantener la Mac despierta, para que tu iPhone siempre pueda llegar a ella.
`scripts/install-supervisor.sh` instala un LaunchAgent que vuelve a abrir Faro si se detiene. Vigila la copia de Faro
que le indiques (`scripts/install-supervisor.sh /ruta/a/Faro.app`, o `FARO_APP=/ruta/a/Faro.app`); si no, la que
compiló este checkout (`desktop/release/Faro.app`), después la de *Aplicaciones* y después la de `~/Applications`. Dice
cuál eligió; `--dry-run` enseña lo que haría sin tocar nada.

### Node para la distribución de Mac

Para incluir los créditos de OpenSSL y de las bibliotecas JavaScript en los avisos legales del paquete, compila Node en un Mac con Apple silicon. La receta usa Xcode, Python 3.12, Ninja y Rust 1.91.1 con Cargo. Descarga el archivo fuente indicado en `server/deploy/node-runtime/node-source.sha256` desde la distribución oficial de Node. La receta comprueba su SHA-256 antes de extraerlo. Ejecuta desde la raíz del proyecto con un directorio de salida nuevo.

```sh
mkdir -p .toolchain
runtime_dir="$PWD/.toolchain/faro-mac-node-26.13.0"
bash server/deploy/node-runtime/build-macos.sh "$HOME/Downloads/node-v26.13.0.tar.xz" "$runtime_dir"
FARO_MAC_NODE_RUNTIME="$runtime_dir" npm run pack -w desktop
```

El empaquetado comprueba el ejecutable, su ABI, SQLite, las firmas criptográficas, TLS y los avisos que se distribuirán con él. Esta selección también llega al servidor independiente que se exporte desde esa app.

### Cua Driver desde su fuente

El empaquetador de Mac puede recompilar Cua Driver 0.47.10 desde el commit de origen `630d27859141de96a74e2b3d986f77a536a6e348`. Añade Rust y Cargo 1.97.1 al PATH y asigna a `FARO_CUA_SOURCE` la ruta a una copia local del repositorio `trycua/cua`. Ejecuta el empaquetado de Mac con esa variable. Cargo descarga las dependencias del archivo de versiones de origen. Con la caché preparada también funciona `CARGO_NET_OFFLINE=true`.

La receta comprueba el archivo de fuentes, las versiones y la biblioteca criptográfica. Compara los siete objetos de ensamblador afectados antes de enlazar, conserva los créditos originales en `CUA-CRYPTO-NOTICE` y verifica la versión y la firma del controlador antes de empaquetar.

### Los componentes nativos

`npm run pack -w desktop` los compila cuando faltan; también puedes compilar cada uno por separado.

| Componente | Qué le da a Faro | Cómo se compila |
|---|---|---|
| `macctl` (Swift) | Usar las apps de la Mac por accesibilidad | `native/macctl/build.sh` |
| `faro-tsnet` (Go) | El túnel privado que usan el iPhone y el iPad | `native/tsnet/build.sh` |
| `faro-voice` (Swift) | Dictado en el propio equipo | `native/voice/build.sh` |
| `faro-auth` (Swift) | Autenticación del propietario en una Mac sin Touch ID | `native/auth/build.sh` |
| `faro-pdftext` (Swift) | El texto de un PDF adjunto | `native/pdftext/build.sh` |
| `faro_notices.node` | Saber si macOS deja a Faro avisar | `native/notices/build.sh` |
| Cua Driver (opcional) | Entregar clics y teclas a apps en segundo plano | `native/cua/prepare.sh` |

- Compila siempre `macctl` con `native/macctl/build.sh`: antes prepara el código de la pantalla bloqueada que enlaza
  (`native/locked-use/prepare.py`), así que un `swift build` a secas en `native/macctl` falla en un clon nuevo.
- `native/cua/prepare.sh` no descarga nada. Toma Cua Driver de un `CuaDriver.app` 0.47.10 que hayas instalado en
  *Aplicaciones* (de [trycua/cua](https://github.com/trycua/cua)), después de comprobar su firma y su hash. Sin él,
  `macctl` usa su propio motor de entrada.
- Los modelos de dictado no están en el repositorio: Faro los descarga dentro de la app cuando se lo pides (*Ajustes ›
  Cómo trabajo*). Igual que el servidor de Actual Budget, con Docker, OrbStack o Colima, o dentro de la caja de Faro.

## iPhone y iPad

El iPhone o iPad necesita iOS o iPadOS 18.1 o posterior y una base Faro propia encendida. Puedes usar un Mac, un PC Debian o Faro Server en un servidor o contenedor. Para un servidor sin pantalla, usa un ordenador de escritorio para instalar la app en el móvil.

### Instalar el IPA de GitHub

Para compilar desde una copia nueva del repositorio público, sigue la [guía comunitaria de Android e iOS](mobile-source.es.md).

1. En el ordenador, descarga `Faro-Mobile-GitHub.ipa` y `SHA256SUMS` de la misma versión. Comprueba el archivo siguiendo las instrucciones de esa versión.
2. Una opción para Linux, macOS y Windows es **iloader**. Descarga la versión estable del sitio del proyecto. En Linux necesita `usbmuxd` para reconocer el móvil por USB. [Sitio oficial de iloader](https://iloader.app/)
3. Conecta el iPhone o iPad por USB, desbloquéalo y acepta **Confiar** si te lo pide. En iloader selecciona el dispositivo, inicia sesión con tu propia cuenta de Apple, pulsa **Importar IPA** y elige el archivo de Faro. La firma vincula esa instalación a tu cuenta.
4. Para abrir la compilación de desarrollo, activa **Ajustes › Privacidad y seguridad › Modo de desarrollador** y confirma el reinicio si iOS lo solicita. Si aparece «Desarrollador no fiable», autoriza tu propia cuenta en **Ajustes › General › VPN y gestión de dispositivos**.
5. Abre Faro. Obtén un código en tu base y escanéalo desde el móvil. [Emparejar con la base](#emparejar-con-la-base)

Con el equipo personal gratuito de Apple, la firma caduca a los siete días. Para renovarla, vuelve a instalar sobre la copia existente con la misma cuenta y el mismo identificador de app. La edición de GitHub sigue siendo gratuita después de cada renovación. [Condiciones del equipo personal de Apple](https://developer.apple.com/help/account/basics/about-your-developer-account)

### Compilar con Xcode

**Una vez: TailscaleKit.** El túnel de la app se compila a partir de `libtailscale`, el oficial de Tailscale, en un
commit fijado, con el Go del proyecto. Lánzalo después de que `native/tsnet/build.sh` haya corrido una vez:

```bash
GOPROXY= native/ios/build-tailscalekit.sh    # → native/ios/Frameworks/TailscaleKit.xcframework
```

Hasta entonces, `mobile/plugins/faro-tailscale/ios/Frameworks/TailscaleKit.xcframework`, un enlace a ese framework, no
apunta a nada y Xcode no puede compilar la app.

**En el simulador:**

```bash
mobile/scripts/build-ios.sh                  # interfaz → cap sync → compilación para el simulador de iOS
```

**En tu propio iPhone o iPad** (iOS 18.1 o posterior):

```bash
cp mobile/ios/App/Signing.example.xcconfig mobile/ios/App/Signing.local.xcconfig
# edítalo: tu Team ID (Xcode › Settings › Accounts) y un identificador de app tuyo, p. ej. com.faro.mobile.tunombre
npm run build -w ui && (cd mobile && npx cap sync ios)
bash mobile/scripts/ios-licenses.sh          # los textos de licencia de las partes nativas, dentro de la app
xcodebuild build -project mobile/ios/App/App.xcodeproj -scheme App -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath mobile/build \
  -xcconfig mobile/ios/App/Signing.local.xcconfig -allowProvisioningUpdates
xcrun devicectl device install app --device <tu dispositivo> mobile/build/Build/Products/Release-iphoneos/App.app
```

`Signing.local.xcconfig` no se sube nunca al repositorio. También puedes abrir el proyecto en Xcode
(`npm run open:ios -w mobile`, después de las líneas de `cap sync` y `ios-licenses.sh` de arriba), elegir tu equipo en
*Signing & Capabilities* y cambiar el identificador de la app; solo no mandes esos cambios en un pull request.

- La edición de GitHub recibe avisos de la base mientras está abierta. Con la app cerrada, iOS decide cuándo le permite consultar la base en segundo plano. Los avisos pendientes se recuperan al volver a conectarse.
- Los avisos al momento con la app cerrada necesitan una cuenta de pago de Apple Developer: tu propia llave de avisos
  (`.p8`), puesta en la Mac en *Ajustes › Dispositivos móviles › Avisos con el iPhone o iPad cerrado*, y una compilación
  con `mobile/scripts/build-ios-push.sh`. Ese guion da a cada compilación un número propio del mismo modo (`IOS_BUILD`
  fija otro), que TestFlight y la App Store necesitan que siga subiendo, y al terminar dice la versión y el número.
- La futura edición de la App Store requiere la misma base Faro encendida. Tras emparejarla podrás iniciar siete días gratis y después desbloquear la app de por vida con un único pago de 4,99 USD al precio local de la tienda. La compilación personal de GitHub usa el canal gratuito por defecto y permite seguir usando Faro de forma indefinida.

### Emparejar con la base

Conecta la base a tu red privada de Tailscale. En Faro para Mac, abre **Ajustes › Dispositivos móviles › Conectar un dispositivo**. En el escritorio Debian, abre **Base Faro › Vincular un dispositivo**. Con Faro Server, consulta `faro-server status` y, cuando la red esté conectada, ejecuta `faro-server pair` en la base. [Guía de Faro Server](plataformas.es.md)

En el iPhone o iPad, configura Face ID o Touch ID, abre Faro e inicia sesión en la misma red de Tailscale cuando la app lo pida. Escanea el QR de la base o elige **Pegar el código**. Si caduca, genera otro desde la base.

## Desarrollar

| Carpeta | Qué es |
|---|---|
| `server/` | El servidor de Faro (Node; el TypeScript se ejecuta tal cual): agentes, herramientas, la puerta de permisos, memoria, proveedores y servicios. `server/mcp/proton` es el conector de Proton; `server/plugins` guarda los dos plugins que vienen de serie. |
| `ui/` | La interfaz (React, Vite), compartida por la Mac, el iPhone y el iPad: Bitácora, Faro, Finanzas y Ajustes. En `ui/src/art` están el faro y la acuarela. |
| `desktop/` | La app de la Mac (Electron): ventana, barra de menús, panel de <kbd>⌥</kbd> <kbd>Espacio</kbd>, el navegador de los agentes, el almacén de secretos, el túnel y las actualizaciones. `desktop/scripts` arma `Faro.app`. |
| `mobile/` | La app de iPhone y iPad: una envoltura de Capacitor alrededor de `ui/dist`, con dos plugins nativos, `faro-secure` (llave en el Secure Enclave, Face ID) y `faro-tailscale` (el túnel). |
| `native/` | Componentes nativos: `macctl`, `cua`, `tsnet`, `ios` (TailscaleKit), `voice`, `auth`, `pdftext`, `notices`, y `locked-use` con `protected-peer` (trabajar con la pantalla bloqueada). |
| `shared/` | Código que comparten servidor, interfaz y escritorio para que no se separen: las pruebas firmadas, las reglas de ampliación, los modelos de calendario y de banca, la vista en vivo. |
| `scripts/` | El supervisor que mantiene Faro encendido, el buscador de textos sin traducir y el corto animado (`scripts/film/`). |

**Trabajar en la interfaz desde un navegador**, contra un servidor de desarrollo con su propia carpeta de datos (los
tokens de aquí son valores de desarrollo local, nada más):

```bash
FARO_DATA_DIR=.faro-dev FARO_PORT=47821 FARO_ADMIN_TOKEN=devtoken FARO_STRONG_TOKEN=devstrong FARO_SECRETS=file node server/src/main.ts
npm run dev -w ui   # después abre http://localhost:5174/#server=http://127.0.0.1:47821&token=devtoken
```

Un servidor que corre sobre otra carpeta de datos que no sea la de Faro no maneja tu Mac: sus agentes no pueden leer tu
calendario, buscar en tu correo ni pulsar en tus apps. Para trabajar en la interfaz dentro de Electron, lanza
`npm run dev:ui` en una terminal y `npm run dev:desktop` en otra.

**Pruebas**

| Parte | Comando |
|---|---|
| Servidor, interfaz y escritorio, una tras otra | `npm test` |
| Servidor · interfaz · escritorio | `npm test -w server` · `npm test -w ui` · `npm test -w desktop` |
| El navegador de los agentes, en un Electron de verdad | `npm run test:browser -w desktop` |
| Tipos | `npm run typecheck` |
| Textos sin traducir | `npm run i18n:check` |
| `macctl` (Swift) | `native/macctl/build.sh --test` |
| El túnel (Go) | `native/tsnet/build.sh test` |
| El servicio de pantalla bloqueada (Swift) | `python3 native/locked-use/prepare.py && swift test --package-path native/locked-use` |
| El núcleo de firmas del iPhone (Swift, contrastado con Node) | `npm run test:secure -w mobile` |

Las pruebas cubren servidor, interfaz y escritorio, además de Swift y Go. Algunas pruebas se
saltan hasta que compilas los componentes nativos que necesitan. Clona el repositorio en algún sitio de tu carpeta
personal, no bajo `/tmp`: algunas pruebas de la caja comprueban que se rechaza escribir junto al código, y la caja
siempre deja escribir en las carpetas temporales.

Con un modelo real: `FARO_EVAL_KEY_FILE=<archivo con la llave> node server/test/eval-conversada.ts` mide si pregunta en
el momento justo, obedece «enséñamelo antes» y pide el dinero por adelantado, sin tocar tu Mac ni tu correo. Usa
`deepseek-flash` de DeepSeek, salvo que le pongas detrás un proveedor y un modelo
(`… eval-conversada.ts openai <modelo>`); entonces el archivo lleva la llave de ese proveedor. Sin el archivo toma
`DEEPSEEK_API_KEY`.
`node server/test/smoke-providers.ts <proveedor> <modelo>` comprueba el adaptador de un proveedor y su caché con
`<PROVEEDOR>_API_KEY`.

Contra el servidor de desarrollo de arriba, con los mismos `FARO_ADMIN_TOKEN` y `FARO_STRONG_TOKEN` en el entorno:
`node server/test/e2e-security.ts` (los límites de la API), `node server/test/e2e-queue.ts` (la cola y «Detener») y
`node server/test/e2e-chat.ts "<mensaje>"`.

**El corto animado.** Está hecho con código. `node scripts/film/shots.ts --lang es` hace las capturas de la app con
datos inventados (una vez por idioma) y después `node scripts/film/render.ts --lang es` rueda el corto. Los dos
escriben en `scripts/film/work/`, que no se versiona. Con `--lang en` sale la versión en inglés.

Los pull requests son bienvenidos. Lee antes [`CONTRIBUTING.md`](../CONTRIBUTING.md).
