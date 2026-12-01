<p align="right"><a href="plataformas.md">English</a> · <b>Español</b></p>

# Faro en Linux, servidores y móviles

Una base guarda las conversaciones, el árbol, los archivos, la configuración, los permisos y las copias. Los móviles se emparejan con ella mediante el túnel privado. Un **escritorio de trabajo** es una sesión gráfica identificada que la base puede abrir en el equipo local o en un invitado aislado. En modo servidor puede existir aunque la máquina física carezca de monitor.

| Dónde se instala la base | Dónde actúa Faro | Clientes previstos |
| --- | --- | --- |
| Mac con Faro de escritorio | Sesión nativa de macOS. El puente de la VM detecta los permisos del invitado. Queda verificar la interacción tras concederlos. | iPhone, iPad y cliente Android de GitHub en pruebas. |
| PC Linux de escritorio | Chat local en GTK, escritorio aislado o un monitor compartido desde el portal del escritorio. | Escritorio local, iPhone, iPad y Android. |
| Linux sin interfaz o contenedor OCI | Escritorio Linux compañero con pantalla virtual. Una VM Linux completa es opcional cuando el anfitrión admite virtualización. | iPhone, iPad y Android. |
| Mac con base administrada desde la terminal | Un contenedor Linux ejecuta Linux. Para ejecutar macOS como invitado, una VM en hardware Apple compatible puede alojar la base y el adaptador gráfico. | iPhone, iPad y Android. |

Windows es una referencia para la experiencia desde la terminal y un posible invitado posterior. Declarar un nuevo sistema base requiere su propio instalador, ciclo de actualizaciones y pruebas de aceptación.

## Decisiones que afectan a la implementación

- **Misma base y protocolo para todos los móviles.** Reutilizar [autenticación](../server/src/api/auth.ts), [socket de eventos](../server/src/api/ws.ts) y [túnel](../native/tsnet). Descubrir capacidades de la base y del escritorio elegido al conectar. La identidad y los permisos siguen ligados al dispositivo y a esa base. Una pantalla macOS no implica que la base tenga acceso a Contactos o al Llavero.
- **Escritorio visible por identidad.** Vincular las observaciones y acciones a una sesión, su generación y la escala de pantalla. Si cambia el escritorio, la geometría o quién tiene el control, invalidar las acciones pendientes. La persona puede parar o tomar el control desde el móvil. Tras un corte, recuperar el estado y la última acción confirmada antes de reanudar. Un clic con resultado incierto requiere volver a observar la pantalla.
- **Separación de datos.** Dar al servidor un volumen persistente y al escritorio invitado su propio disco o volumen. La comunicación se hace por socket local o red privada autenticada. Un escritorio invitado recibe únicamente archivos que la persona decida compartir. Eliminar el invitado conserva el chat. El proceso que maneja el escritorio carece de acceso al socket del motor de contenedores y a la base de secretos.
- **Escritorio de servidor.** El primer adaptador usa TigerVNC como servidor X11, Openbox y aplicaciones Debian en un contenedor sin red. Se controla mediante un socket Unix. En un PC con escritorio también se puede usar el monitor que comparta la persona. [Investigación de proyectos](escritorios-investigacion.es.md)
- **Privilegios del anfitrión.** La base conserva las decisiones de [autorización](../server/src/gate/policy.ts). En Linux, un componente de almacenamiento seguro y una prueba de presencia propios tienen que preceder a operaciones protegidas. Cuando falte un proveedor, mostrar la capacidad como indisponible. La prueba de presencia del teléfono no otorga acceso general al equipo.

## Orden de desarrollo y condiciones de salida

| Hito | Cambios y dependencias | Cómo se demuestra que está listo |
| --- | --- | --- |
| 1. Núcleo y transporte | Compilar el túnel para Linux amd64 y arm64. Después, separar rutas XDG, procesos y secretos del [arranque actual](../server/src/main.ts). Implementar alta local del propietario y un supervisor con apagado limpio. | Compilación y ejecución en ambas arquitecturas. Inicio sin sesión gráfica, reinicio con la misma identidad, copia y restauración. Sin claves administrativas en los registros. La configuración actual de macOS sigue funcionando. |
| 2. Bases Linux | Entregar el servicio sin interfaz y una imagen OCI multiarch con usuario sin privilegios, volumen, comprobación de salud y canal de emparejamiento local. Entregar la ventana GTK con el chat compartido en WebKit e integrar los portales para controlar la sesión gráfica de la persona. | Instalar desde cero en un PC y en un servidor. Emparejar y revocar un móvil. Reemplazar el contenedor con los mismos datos y recuperar el mismo chat. Un rechazo del portal deja el escritorio cerrado. |
| 3. Clientes intercambiables | En paralelo al hito 2, reutilizar la UI compartida y portar a Android los adaptadores de red, almacenamiento de claves, biometría, ciclo de vida, QR, enlaces y avisos. En iOS/iPadOS, adaptar el alta a las capacidades de la base. | Matriz de iPhone, iPad y Android contra Mac, Linux Desktop, Linux Server y OCI. Vincular, enviar un mensaje, salir más de un minuto, recuperar el borrador, enviar una sola vez y revocar. Incluir cambio Wi‑Fi/datos y reinicio del servidor. |
| 4. Sesión gráfica sin monitor | Añadir al supervisor operaciones para crear, iniciar, inspeccionar, detener y eliminar escritorios por ID. Primero, probar Linux sin KVM. Después, probar VM Linux y VM macOS donde se disponga de virtualización y de derechos de uso. | Desde una terminal, abrir un editor en el invitado, escribir acentos, guardar, cambiar resolución, recuperar el control desde el móvil y terminar. Comprobar el archivo en el invitado, la ausencia de cambios en el anfitrión y el chat tras borrar el invitado. |
| 5. Distribución | Firmar y probar cada canal contra versiones compatibles de base. Mantener las variantes comerciales en el empaquetado móvil. La actualización de una base nunca introduce un cobro en los clientes gratuitos. | Una compra se restaura en iPhone y iPad. Instalar desde una cuenta GitHub externa, actualizar encima de la versión anterior y conservar claves e historial. Publicar por canal las versiones y limitaciones comprobadas. |

**Primer incremento de este PR.** El [script del túnel](../native/tsnet/build.sh) acepta `linux/amd64` y `linux/arm64`. Cada artefacto se escribe en su directorio y se valida antes de reemplazar el anterior. Reutiliza el mismo protocolo de emparejamiento y la versión fijada de Tailscale. El paquete Debian y el contenedor se describen más abajo. El chat GTK y el escritorio Linux aislado se verificaron por separado. Más abajo se describe el APK nativo de Android y su verificación.

### Pruebas de este incremento

En una máquina virtual Alpine Linux 3.24.4 con kernel 6.18 se ejecutaron las 31 pruebas del túnel en arm64. La misma batería pasó para amd64 bajo emulación QEMU. Incluye el alta interactiva contra un servicio de control local de prueba y la recuperación de la identidad al reiniciar. También se ejecutaron los binarios de distribución y se comprobó que envían los eventos JSON de salida y los diagnósticos por canales separados. Para repetir la compilación se usa `native/tsnet/build.sh linux/arm64` o `native/tsnet/build.sh linux/amd64`. El comando `native/tsnet/build.sh test` ejecuta las pruebas de la arquitectura anfitriona.

Dentro de esa VM, una terminal levantó una pantalla Xvfb de 1024 × 768, abrió una ventana X11 y escribió una línea mediante eventos de teclado. Se verificaron el texto guardado y el cambio entre dos capturas del escritorio. Fue una prueba de la sesión gráfica aislada. La integración del adaptador y la cesión al móvil se describen más abajo. Las pruebas de Wayland y los equipos físicos pendientes se detallan más abajo.

## Faro Server desde la terminal de un Mac

En un Mac con Apple silicon, el paquete independiente incluye Node, SQLite y el túnel de Faro. Extrae la carpeta en una ubicación estable. Para compilar el archivo a partir de la app firmada de esta rama, ejecuta `server/deploy/macos/package.sh /ruta/a/Faro.app Faro-Server-macOS-arm64.tar.gz`.

```sh
mkdir -p "$HOME/Applications"
tar -xzf Faro-Server-macOS-arm64.tar.gz -C "$HOME/Applications"
"$HOME/Applications/FaroServer/bin/faro-server" serve
```

En otra terminal ejecuta `"$HOME/Applications/FaroServer/bin/faro-server" status`. Abre el enlace de Tailscale que muestra y, tras iniciar sesión, ejecuta el mismo comando con `pair` para ver el QR. Un iPhone, iPad o Android de la misma red privada puede emparejarse. La base se anuncia como `faro-mac-server` y usa un puerto local disponible. Guarda su identidad y sus chats en `~/Library/Application Support/Faro Server/data`, su clave en `~/.config/faro/server.key` y los archivos de trabajo en `~/Faro Server/Work`. Para restaurar la base, conserva la clave y los datos en copias privadas separadas. Faro.app puede seguir usando su propia base.

Faro Server recuerda el puerto local que recibió en su primer arranque. Si otra aplicación lo ocupa, la base sigue accesible en un puerto temporal y recupera el habitual al reiniciarse cuando ya esté libre. Si un proveedor exige una dirección OAuth fija también durante esos conflictos, puedes reservar un puerto concreto para esta base. Por ejemplo, ejecuta `export FARO_PORT=47830` antes de `serve` o antes de generar el archivo de launchd que se muestra a continuación. El archivo guarda ese valor para los siguientes arranques. Copia en el servicio la dirección que muestre Faro en **Ajustes → Conexiones**.

Para iniciar Faro al entrar en tu sesión, detén primero la ejecución en primer plano con Ctrl+C. Con la misma cuenta que usaste para emparejar el móvil, ejecuta lo siguiente.

```sh
cli="$HOME/Applications/FaroServer/bin/faro-server"
job="$HOME/Library/LaunchAgents/com.luumlabs.faro.server.plist"
mkdir -p "$HOME/Library/LaunchAgents"
"$cli" launchd-plist > "$job"
launchctl bootstrap "gui/$(id -u)" "$job"
"$cli" status
```

Para descargar el servicio de la sesión usa `launchctl bootout "gui/$(id -u)/com.luumlabs.faro.server"`. Para quitar también el inicio en sesiones posteriores, retira su plist de `~/Library/LaunchAgents`. En un Mac dedicado, `launchd-plist --system` genera un LaunchDaemon con el usuario actual como propietario del proceso. Un administrador puede instalar el paquete en una ruta estable accesible al arrancar, generar el plist como la cuenta de servicio desde esa ruta, instalarlo como `root:wheel` con modo `0644` en `/Library/LaunchDaemons` y cargarlo con `sudo launchctl bootstrap system /Library/LaunchDaemons/com.luumlabs.faro.server.plist`. Usa una sola modalidad por base. El servicio de usuario se ha probado con un cierre inesperado y recuperación de identidad. En un invitado macOS 27.2.1 sobre Apple silicon se desactivó el inicio de sesión automático, se apagó la VM y se volvió a encender desde su disco. Antes del primer inicio gráfico, el LaunchDaemon respondió en `/api/health` con la cuenta de servicio sin privilegios. El identificador de la base, el puerto y la clave de permisos `0600` coincidieron con los del arranque anterior. [Servicios de launchd](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

Para conectar un escritorio de trabajo Linux, prepara el invitado con los pasos de la sección de escritorio Linux de esta guía. En la terminal del Mac, abre un túnel SSH hasta el socket del invitado. Sustituye el alias y la ruta de ejemplo por los de la cuenta que inició el escritorio. El directorio local debe ser privado y el socket debe tener un nombre nuevo en él.

```sh
install -d -m 700 "$HOME/.faro-sockets"
ssh -N -o ExitOnForwardFailure=yes -L "$HOME/.faro-sockets/linux.sock:/home/usuario/.local/share/faro-desktop/control/control.sock" mi-vm-linux
```

En otra terminal exporta `FARO_DESKTOP_SOCKET="$HOME/.faro-sockets/linux.sock"` antes de `serve` o de generar el plist. Verifica la sesión con `faro-server desktop status` usando la ruta del ejecutable anterior. El túnel necesita estar activo mientras usas el escritorio. El invitado recibe las acciones que autorizas desde el móvil o el chat.

### Un escritorio macOS dentro de una VM

En Apple silicon, Faro Server puede conectarse a un Mac virtual de **terminal-mac** mediante un socket privado en el anfitrión. Prepara un invitado dedicado con el asistente del proyecto. Dentro de la VM, abre TerminalMacGuest y concédele grabación de pantalla y accesibilidad. Si cierras sesión o retiras el permiso, Faro deja de entregar imágenes y libera el control. Para iniciar el puente se necesita Python 3 y la ruta al ejecutable de terminal-mac. [Preparación del invitado](https://github.com/govijr/terminal-mac#one-time-guest-setup)

```sh
# En el Mac anfitrión. Sustituye las dos rutas por las de tu instalación.
FARO_RUNTIME="$HOME/Applications/FaroServer"
VM_CLI="$HOME/.local/bin/terminal-mac"
install -d -m 700 "$HOME/.faro-sockets"
"$VM_CLI" up faro --no-view
python3 "$FARO_RUNTIME/faro-guest/macos_guest.py" --terminal-mac "$VM_CLI" \
  --machine faro --socket "$HOME/.faro-sockets/mac.sock"
```

Con el puente en marcha, exporta `FARO_DESKTOP_SOCKET="$HOME/.faro-sockets/mac.sock"` antes de arrancar Faro Server o generar su servicio launchd. Si ya está en ejecución, reinícialo con esa configuración. Desde el móvil emparejado, abre **Escritorio de trabajo**, toma el control y pulsa **Buscar una app** para abrir Spotlight en el invitado. «Guardar» envía ⌘S. Puedes devolverle el control a Faro desde el mismo chat. Para cerrar el escritorio, termina el puente y ejecuta `terminal-mac stop faro`.

La prueba en una VM real de macOS 27.2.1 arrancó el ayudante y confirmó que, con los permisos pendientes, Faro devolvía el mensaje de configuración y ninguna imagen. La cesión, los reintentos y el rechazo de capturas antiguas también tienen pruebas de protocolo reproducibles con `python3 server/scripts/test-macos-guest.py`. Queda pendiente verificar la captura, la escritura y la cesión desde un móvil con los permisos concedidos dentro de la VM.

### Comprobar el paquete de Mac

Sobre el archivo extraído, `python3 server/scripts/test-macos-server.py /ruta/a/FaroServer` inicia un servicio temporal de launchd. Abre el flujo de acceso a ChatGPT y devuelve una cancelación al puerto local desde el que Faro lo inició. Después reproduce una interrupción durante la creación de la clave, fuerza el cierre del proceso y comprueba que la base recupera su identidad, su clave y el acceso desde el navegador.

Para repetir la prueba móvil con una red privada de laboratorio, pasa `macos:/ruta/absoluta/a/FaroServer` como base a `mobile/scripts/test-linux-base.py` o `mobile/scripts/test-android-linux.py` y añade `--restart-base`.

Tras un reinicio de la base y 70 segundos en segundo plano, el campo del chat se vació al enviar el borrador a los 1220 ms de la activación en un iPhone simulado y a los 1283 ms de la reanudación en un Pixel emulado. Ambos conservaron el borrador, registraron un solo mensaje en SQLite y recibieron la revocación. En otra ejecución, el iPhone guardó «Faro móvil · árbol y café» en el editor de un invitado Debian conectado por SSH. El archivo se leyó directamente en el invitado. Después de otro reinicio y 70 segundos fuera de la app, el campo se vació a los 1335 ms de volver.

Al probar con el panel de escritorio abierto se detectó que el cliente lo cerraba al perder la conexión. La interfaz conserva ahora el panel y el texto pendiente durante la reconexión. Antes de reactivar los controles, solicita la pantalla y el estado de control del invitado. En iPad Pro de 13 pulgadas simulado se dejó el escritorio en manos del chat, se reinició la base durante 70 segundos en Ajustes y se volvió directamente al editor. Tras la activación, se recuperó el control, se liberó y se envió el borrador. El campo del chat se vació a los 1471 ms. SQLite registró un solo mensaje y el iPad recibió la revocación.

En Android 15, el Pixel también volvió al editor sin abrir el panel de nuevo. La base confirmó que el escritorio y el chat que tenía el control eran los mismos antes y después del reinicio. Tras la reanudación, se recuperó el control, se liberó y se envió el borrador. El campo del chat se vació a los 2042 ms. Para repetirlo, añade `--desktop-socket RUTA` al recorrido de Android.

### Regreso al chat con una base Mac

Estos ensayos usaron un iPhone 18 Pro Max simulado y una red privada de laboratorio. El primer tiempo empieza al reactivarse la app y termina cuando se vacía el campo de envío. El segundo empieza cuando el Mac pide abrir la app y termina cuando una consulta independiente encuentra el mensaje en SQLite.

| Tiempo en Ajustes | Estado de la base al volver | Campo de envío vacío | Mensaje observado en la base |
| --- | --- | ---: | ---: |
| 70 s | Reiniciada durante la ausencia | 1,29 s | 4,24 s |
| 5 min | Reiniciada durante la ausencia | 5,89 s | 8,85 s |
| 70 s | Apagada al volver. Se inició después de que la app mostrara la desconexión con el borrador intacto. | 6,66 y 8,01 s | 7,63 y 8,75 s |

En todos los recorridos se recuperó el borrador, SQLite registró una única copia y el iPhone recibió la revocación. Para repetir el segundo ensayo, añade `--background-seconds 300 --restart-base` al comprobador de iOS. Para el tercero utiliza `--offline-on-return`. La prueba física con cambio entre Wi‑Fi y datos móviles sigue pendiente.

Si se elimina en el PC el chat abierto mientras el móvil está desconectado, una respuesta 404 de la misma base permite descartar ese historial y abrir la conversación actual. Los fallos temporales de red vuelven a intentarse. La prueba de interfaz cubre la llegada en distinto orden del título y del historial.

## Instalar Faro Server en Debian

Ejecuta `dpkg --print-architecture` en el servidor. Descarga el paquete `faro-server` correspondiente a `amd64` o `arm64` desde las [versiones de Faro](https://github.com/luumlabs/faro/releases). Comprueba la huella con el manifiesto de esa versión. Abre una terminal en la carpeta que contiene únicamente los paquetes de esa entrega. Ejecuta estos comandos desde la cuenta que será dueña de la base. El paquete incluye Node y el túnel privado.

```sh
arch=$(dpkg --print-architecture)
sudo apt install ./faro-server_*_"$arch".deb
systemctl --user daemon-reload
systemctl --user enable --now faro-server.service
faro-server status
```

Si la red aparece como `starting`, vuelve a ejecutar `faro-server status` cuando haya iniciado el túnel. Abre en un navegador el enlace `authURL` que aparece al solicitar el inicio de sesión. Cuando el estado de la red sea `running`, ejecuta `faro-server pair` en la terminal y escanea el QR desde Faro Mobile. El comando también muestra un código que puedes pegar en la app. Para que el servidor arranque antes de que alguien inicie sesión, un administrador puede ejecutar `sudo loginctl enable-linger "$USER"`. Tras actualizar, ejecuta `systemctl --user daemon-reload` y `systemctl --user restart faro-server.service`. Antes de desinstalar, usa `systemctl --user disable --now faro-server.service`. Si la base deja de responder a tres comprobaciones seguidas (una por minuto), se reinicia sola. Los datos y la clave se guardan en el directorio personal del propietario.

Con **Ajustes › Tú › Idioma › Automático**, la base usa los idiomas de su entorno Linux y la región de `LC_TIME` para fechas y números. Si eliges español o inglés en Faro, esa elección se aplica también al móvil. La configuración de Compose incluida toma el idioma y la región del entorno desde el que la ejecutas. Para aplicar un cambio de entorno, reinicia el servicio de usuario en Debian o vuelve a ejecutar `docker compose up -d` con tu archivo de Compose.

### Compilar los paquetes desde el código fuente

Desde la raíz del repositorio en Debian 12 o posterior con Docker Buildx, este comando genera los dos paquetes en `server/build/deb`. Quien mantenga el repositorio también puede activar `debian_packages` en el flujo manual `CI` de GitHub Actions. El flujo compila, instala y prueba cada arquitectura y conserva los paquetes con sus huellas durante siete días. La versión de prueba identifica la ejecución y el intento.

```sh
arch=$(dpkg --print-architecture)
docker buildx build --platform "linux/$arch" --target deb --output type=local,dest=server/build/deb -f server/deploy/Dockerfile .
```

Para preparar una descarga pública de Debian, usa el objetivo `release-deb`. Compila Node 26.13.0 desde la fuente verificada para esa arquitectura, comprueba el ABI de SQLite y conserva las atribuciones de OpenSSL en `/opt/faro/OPENSSL-NOTICE`, junto a `Node-LICENSE`, que incluye la licencia original de Node y los avisos de sus módulos JavaScript. Al empaquetar se comprueba que las direcciones trasladadas estén en los avisos y que el ejecutable ya no las contenga. El objetivo `deb` produce un paquete de desarrollo con el runtime de la imagen oficial. Las dos variantes tienen versiones distintas. Ambas instalan el conversor de imágenes de Debian para que el chat pueda leer las fotos HEIC y HEIF de un teléfono.

```sh
arch=$(dpkg --print-architecture)
docker buildx build --platform "linux/$arch" --target release-deb \
  --output type=local,dest=server/build/release -f server/deploy/Dockerfile .
```

La compilación inicial de Node utiliza tres trabajos en paralelo. `--build-arg FARO_NODE_JOBS=2` reduce el uso de memoria. Para reutilizar el mismo runtime entre versiones de Faro, exporta el objetivo `release-node` con `--output type=local,dest=server/build/runtime-$arch` y pasa `--build-context release-node=server/build/runtime-$arch` al construir `release-deb`. El empaquetador vuelve a comprobar la arquitectura, la versión y los avisos.


## Emparejar desde el escritorio Debian

En Ubuntu con AppArmor 4, el paquete de escritorio incluye un perfil para `/usr/bin/faro-base`. WebKit lo utiliza para aislar el contenido del chat.

En un PC con escritorio puedes instalar la ventana **Base Faro** junto al servidor. Desde la carpeta que contiene los paquetes de esta versión, ejecuta:

```sh
sudo apt install ./faro-server_*_"$(dpkg --print-architecture)".deb ./faro-base-desktop_*_"$(dpkg --print-architecture)".deb
```

1. Abre **Base Faro** en el menú de aplicaciones y pulsa **Iniciar Faro al abrir sesión**. El servicio de tu cuenta mantiene la base encendida aunque cierres la ventana.
2. Para conversar en el PC, pulsa **Abrir Faro**. La primera vez, elige el modelo que usará tu base. El chat local funciona antes de iniciar sesión en Tailscale. Para usar Faro desde un móvil, pulsa **Conectar con Tailscale**. Usa en el navegador la misma cuenta que en tu iPhone, iPad o Android. La ventana detecta cuándo está lista la red.
3. Pulsa **Vincular un dispositivo** y escanea el QR desde Faro Mobile. También puedes copiar el código y pegarlo en el móvil. La ventana oculta el QR cuando caduca o detecta un dispositivo recién vinculado.
4. Para retirar el acceso, pulsa **Quitar** junto al nombre del dispositivo y confirma. El chat sigue en tu PC.

La ventana local funciona en X11 y Wayland. En un escritorio Wayland, instala los dos paquetes Debian. Si actualizas una base en marcha, termina el turno actual y ejecuta `systemctl --user daemon-reload` y después `systemctl --user restart faro-server`.

### Compartir un monitor del PC Linux

1. Abre **Base Faro** en el PC y pulsa **Compartir esta pantalla**. Autoriza el control remoto en el diálogo del sistema. En GNOME, elige allí el monitor. En Plasma con varios monitores, Faro muestra una vista previa local de cada uno. Pulsa la pantalla que quieres compartir. Si el escritorio ofrece permiso para pegar texto, al usarlo se sustituye el contenido del portapapeles del PC.
2. En el móvil, abre **Escritorio de trabajo** desde un chat. Elige **Tomar el control** para interactuar tú o **Dar el control a Faro** para cedérselo a ese chat. Los atajos y el texto se envían a la aplicación que tiene el foco. Marca **Pegar en una terminal** si esa aplicación usa Ctrl+Mayús+V.
3. Pulsa **Dejar de compartir** en el PC o cierra Base Faro para terminar. Si cambias la configuración del monitor, vuelve a compartirlo. Un escritorio aislado configurado con `FARO_DESKTOP_SOCKET` tiene prioridad. Las bases sin pantalla pueden usar el escritorio dedicado que se describe más abajo.

En una sesión GNOME de Debian virtualizada, el editor recibió las mayúsculas, los acentos y un emoji tal como se enviaron. Repetir el identificador de entrada insertó el texto una sola vez. Al cancelar el diálogo u omitir el permiso de entrada, el control quedó cerrado. El servidor instalado devolvió HTTP 412 antes del permiso y tras bloquear la sesión. Su API local verificó un clic, dos líneas de texto Unicode, un reintento sin duplicados y el rechazo de una captura antigua. En KDE Plasma 6.3.6 con OpenGL se eligió una pantalla entre dos monitores virtuales con escalas del 100 % y el 150 %. Un clic cerca del borde y una tecla llegaron a cada ventana. Faro verifica la posición efectiva del puntero antes de pulsar o desplazar. Esta versión de Plasma admite teclas individuales y atajos. El pegado requiere un portal que ofrezca portapapeles. Queda la prueba de conexión y desconexión de pantallas físicas. [Portal de escritorio remoto](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html) · [Portal del portapapeles](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Clipboard.html)

Un iPad simulado y un emulador Android escribieron texto con acentos y emoji en un editor GTK del monitor compartido y cedieron el control al chat. Tras volver de Ajustes, recuperaron el mismo escritorio y el borrador. Cada envío dejó un solo mensaje en SQLite. Para repetir el ensayo, usa un monitor de laboratorio, concede el control remoto y el portapapeles en el diálogo local y sitúa el foco en un editor que refleje su contenido en un archivo vacío. Pasa `--desktop-socket RUTA_SOCKET --shared-editor RUTA_ARCHIVO` a la prueba de iOS o Android. Al detener WirePlumber en esa sesión, la ventana explicó el fallo de vídeo, siguió respondiendo y mantuvo cerrado el control remoto.

En la prueba gráfica de Debian 13 se inició el servicio de usuario desde cero, se leyó el QR de los píxeles de la ventana y se comprobó el botón de copia. Con ese código, un iPhone simulado se vinculó, recuperó su borrador tras 70 segundos en segundo plano y un reinicio del servidor, y envió un solo mensaje. Se canceló una retirada de acceso antes de confirmar otra y verificarla en el teléfono. Para repetir el recorrido, instala `xvfb xauth dbus-x11 python3-pil zbar-tools` en el equipo de pruebas y añade `--base-window --restart-base` al comando de la prueba del cliente iOS.

La ventana de chat carga la misma interfaz que el móvil desde los archivos instalados en el PC. Conserva el borrador mientras se reinicia su base. Las decisiones que requieren verificar tu identidad se pueden aprobar desde un móvil vinculado.

En WebKit de macOS, la prueba de la interfaz compartida encontró un Android ya vinculado en Ajustes. Con la ventana abierta, simuló el inicio de sesión en Tailscale, comprobó que el QR cambiaba al cambiar la dirección de la base y que desaparecía al cerrar sesión. También reinició la base con un borrador abierto y comprobó en SQLite que se guardó una sola copia del mensaje y la respuesta del modelo de prueba. Para comprobar por separado el paquete gráfico de Debian, ejecuta este recorrido en una sesión de pruebas con el puerto local 11434 libre y ambos paquetes instalados.

```sh
GTK_A11Y=none GDK_BACKEND=x11 GSK_RENDERER=cairo dbus-run-session -- xvfb-run -a /usr/bin/python3 mobile/scripts/test-linux-chat.py
```

## Probar Faro Server desde el código

El servidor de este PR ya arranca sin entorno gráfico. En una instalación de desarrollo Linux con las dependencias del proyecto y el túnel compilado, ejecuta los siguientes comandos desde la raíz. Cambia `arm64` por `amd64` si corresponde.

```sh
npm ci
npm run build -w server
export FARO_TSNET_BIN="$PWD/native/tsnet/bin/linux-arm64/faro-tsnet"
node server/dist/faro-server.js serve
```

Desde una segunda terminal de la misma cuenta, ejecuta `node server/dist/faro-server.js status` para ver el estado y el enlace de acceso a la red privada. Una vez conectada, `pair` genera el código temporal para el móvil. `devices` muestra los equipos registrados y `revoke <id>` revoca uno. Estos comandos usan un socket Unix privado. La API escucha en la dirección de bucle local.

Los datos nuevos van a `$XDG_DATA_HOME/faro` (por defecto `~/.local/share/faro`). La clave de las credenciales cifradas se guarda en `$XDG_CONFIG_HOME/faro/server.key` (por defecto `~/.config/faro/server.key`). Guarda una copia privada de la clave separada de la copia de los datos. Puedes suministrar una clave existente de 32 bytes mediante `FARO_SERVER_KEY_FILE`. Si ya usabas el servidor de desarrollo con credenciales en texto plano, elige otro `FARO_DATA_DIR` para este servicio.

En Debian 13 arm64 se comprobó la primera apertura, la identidad tras apagar el servicio y tras interrumpirlo a la fuerza, el rechazo de una segunda instancia y el rechazo de una petición sin autenticar. El paquete amd64 se instaló en un entorno Debian 12 limpio bajo QEMU y atendió los comandos del propietario con un usuario sin privilegios. En Debian 13 arm64, el servicio instalado con el paquete volvió a arrancar automáticamente con la misma identidad al forzar el cierre de su proceso. La prueba del contenedor pasó en arm64 nativo y en amd64 emulado. Cada imagen se ejecutó sin privilegios, con la raíz de solo lectura y sin puertos publicados. La prueba escribió un mensaje de ejemplo en SQLite, interrumpió y reemplazó el contenedor, archivó por separado los dos volúmenes detenidos y los restauró en volúmenes vacíos. En ambas recuperaciones se conservaron el mensaje, la identidad y la clave. Para repetirla con una imagen local, ejecuta `bash server/scripts/test-oci.sh IMAGEN linux/amd64` o usa `linux/arm64`. Queda pendiente el emparejamiento con un móvil físico.

### Iniciar la base con Docker Compose

Desde la raíz del repositorio, puedes construir e iniciar la imagen en tu propio motor Linux con Docker Compose. Los dos volúmenes con nombre conservan los datos del servicio y la clave por separado.

```sh
docker compose -f server/deploy/compose.yaml up --build -d
docker compose -f server/deploy/compose.yaml exec faro faro-server status
docker compose -f server/deploy/compose.yaml exec faro faro-server pair
```

El enlace de acceso a la red privada se consulta con `status`. Completa ese paso antes de pedir el código con `pair`. El estado saludable indica que el servidor local responde, incluso cuando aún está esperando ese inicio de sesión. Para detenerlo conservando los volúmenes, usa `docker compose -f server/deploy/compose.yaml down`.

### Instalar las imágenes ya compiladas

El paquete `faro-contenedores-linux-amd64.tar` corresponde a un motor Docker Intel o AMD de 64 bits. Elige `faro-contenedores-linux-arm64.tar` para un motor ARM de 64 bits, incluido Docker que ejecute Linux en un Mac con Apple silicon. Extrae el archivo y entra en la carpeta que contiene `imagenes.tar.gz`. Con Docker Compose v2 puedes arrancar la base desde la terminal.

```sh
docker load -i imagenes.tar.gz
docker compose up -d --no-build --pull never --wait
docker compose exec faro faro-server status
```

Abre el enlace de Tailscale y, una vez conectada la base, ejecuta `docker compose exec faro faro-server pair`. Para añadir el escritorio Linux aislado a la misma base, ejecuta `docker compose -f compose.yaml -f compose.desktop.yaml up -d --no-build --pull never --wait` desde esa carpeta. Conserva el nombre del proyecto de Compose en cada actualización para recuperar los mismos volúmenes. Si ya usabas un proyecto con otro nombre, identifícalo con `docker compose ls` y añade `-p NOMBRE` a los comandos de Compose.

## Usar el escritorio Linux desde el móvil o la terminal

Desde la raíz del repositorio, inicia los dos servicios en un motor de contenedores Linux. En un Mac se puede usar un motor que ejecute contenedores Linux. El invitado incluye un editor, un gestor de archivos y una terminal. Los archivos de su carpeta personal, las conversaciones y las claves de la base tienen volúmenes independientes.

```sh
desktop_compose() { docker compose -f server/deploy/compose.yaml -f server/deploy/compose.desktop.yaml "$@"; }
desktop_compose up --build -d
desktop_compose exec faro faro-server status
desktop_compose exec faro faro-server desktop status
```

Completa el acceso a la red privada de la base y empareja el móvil. En el chat, abre **Escritorio Linux**. **Tomar el control** permite pulsar en la imagen o escribir en la ventana activa. **Dar el control a Faro** asigna el escritorio al agente de ese chat. La persona puede ver cómo trabaja y recuperar el control. Los demás chats indican que está ocupado. Si el móvil pasa 15 minutos sin ver el escritorio ni enviar acciones, el control vuelve al propietario de la base. Desde la terminal, el propietario también puede recuperarlo con `desktop_compose exec faro faro-server desktop take`.

Para guardar una captura en un archivo nuevo de la máquina donde ejecutas Docker, usa estos comandos. La primera línea crea el JPEG dentro del contenedor y muestra la sesión y el identificador de captura. Para enviar una acción con `desktop act`, facilita un JSON por la entrada estándar con `session`, `frame`, un `id` único y `action`, por ejemplo `{"kind":"open","app":"editor"}`. Vuelve a observar después de cada acción. Una captura anterior pierde validez cuando cambia el control o se reinicia el invitado.

```sh
desktop_compose exec -T faro faro-server desktop observe /tmp/desktop.jpg
desktop_compose cp faro:/tmp/desktop.jpg ./desktop.jpg
```

Para detener ambos servicios y conservar los datos, ejecuta `desktop_compose down`. El escritorio utiliza una pantalla virtual sin puerto VNC publicado. El proceso gráfico se ejecuta con un usuario propio, sin red, y la base recibe acceso al socket de control. La carpeta personal del anfitrión y sus claves quedan fuera del invitado. Quienes usen sucesivamente el mismo escritorio comparten sus ventanas y documentos.

### Añadir el escritorio al paquete Debian

Usa la misma cuenta Linux que ejecuta el servicio de Faro. Desde la raíz del repositorio:

```sh
export FARO_DESKTOP_UID="$(id -u)" FARO_DESKTOP_GID="$(id -g)"
export FARO_DESKTOP_DIR="$HOME/.local/share/faro-desktop"
install -d -m 700 "$FARO_DESKTOP_DIR" "$FARO_DESKTOP_DIR/control" "$FARO_DESKTOP_DIR/home"
docker compose -f server/deploy/desktop.host.yaml up --build -d
systemctl --user edit faro-server.service
```

Añade lo siguiente al servicio. Si elegiste otro directorio, ajusta la ruta. Después ejecuta `systemctl --user restart faro-server.service` y `faro-server desktop status`.

```ini
[Service]
Environment=FARO_DESKTOP_SOCKET=%h/.local/share/faro-desktop/control/control.sock
```

### Verificación del escritorio

En Debian arm64 nativo y amd64 emulado, el propietario abrió un editor real desde la terminal, escribió texto con acentos, cambió la resolución y guardó el archivo una sola vez al repetir una petición. Al reiniciar el invitado se conservaron sus archivos. Al recrear únicamente su carpeta personal se conservaron la identidad de la base y el chat de prueba en SQLite. También se comprobaron las herramientas reales del agente, un segundo dispositivo, otro chat, la caducidad del control móvil y la omisión del JPEG cuando la pantalla sigue igual. Para repetirlo con tus imágenes locales, ejecuta `python3 server/scripts/test-desktop.py IMAGEN_SERVIDOR IMAGEN_ESCRITORIO --platform linux/arm64` o elige `linux/amd64`.

Un iPhone 18 Pro Max y un iPad Pro de 13 pulgadas simulados abrieron el invitado, escribieron «Faro móvil · árbol y café», guardaron el archivo en Documentos, cedieron el control a Faro y lo recuperaron. Debian leyó el texto guardado de forma independiente. Tras 70 segundos en Ajustes, ambos enviaron el borrador una sola vez. Desde la activación de UIKit hasta vaciarse el campo de envío se midieron 1394 ms en iPhone y 1194 ms en iPad, con un reinicio de la base durante la prueba del iPad. Para repetir este recorrido, añade `--desktop-socket RUTA --desktop-documents DIRECTORIO` a la prueba móvil descrita más abajo y apunta a un invitado desechable. La opción `--desktop-screenshot NUEVA.png` captura la pantalla real del simulador.

## Prueba del cliente iOS contra una base Linux

En iOS 27.2 se emparejaron simuladores nuevos de iPhone 18 Pro Max y de iPad Pro de 13 pulgadas con el paquete de Faro Server instalado en Debian 13 arm64. Cada app canjeó el código de un solo uso desde su pantalla de emparejamiento. Los dos nodos usaron el túnel de Faro en una red de laboratorio con coordinación y retransmisión locales. El cliente guardó un borrador y pasó 70 segundos en segundo plano con Ajustes en primer plano. Al volver, el texto seguía en el chat. En dos recorridos por dispositivo, desde el aviso de vuelta de UIKit hasta que se vació el campo de envío se midieron 877 y 108 ms en iPhone y 829 y 2319 ms en iPad. La comprobación independiente en SQLite encontró un único mensaje con ese texto. La revocación desde Debian devolvió ambas apps a la pantalla de emparejamiento.

Para repetirlo, usa un Mac con Xcode y las dependencias de compilación de Faro Mobile, y un equipo Linux accesible por SSH con el paquete Debian instalado. El guion crea su propio simulador del modelo indicado, sus datos de prueba y dos puertos de loopback. Los retira al terminar.

```sh
python3 mobile/scripts/test-linux-base.py MI_LINUX UDID_DE_UN_SIMULADOR --branch-screenshot ramas.png
```

Puedes añadir `--restart-base` para reiniciar el proceso de Faro Server durante los 70 segundos que la app pasa en segundo plano. En este recorrido con el iPhone simulado, la base conservó su identidad y el móvil recuperó el mismo borrador. El campo se vació a los 92 ms de volver, SQLite guardó el mensaje una vez y la revocación llegó al cliente.

### Repetir la prueba con un iPhone físico

1. Inicia una base Linux de prueba. Abre el enlace que muestra `faro-server status` y comprueba el nombre del equipo antes de conectarlo en Tailscale. Espera a que el mismo comando muestre `running`.
2. Ejecuta `faro-server pair` y escanea el código desde la app de prueba. En una instalación nueva, el iPhone también pide iniciar sesión en Tailscale. Usa la misma cuenta y vuelve a Faro. Comprueba con `faro-server devices` que aparece el teléfono de prueba.
3. En el chat, escribe un texto único y déjalo como borrador. Vuelve a la pantalla de inicio del iPhone durante 70 segundos. Abre Faro, comprueba que sigues en el mismo chat y envía el borrador una vez. Vuelve a abrir el chat y comprueba que el texto aparece una sola vez.
4. Repite la prueba con otro texto. Esta vez pasa de Wi-Fi a datos móviles mientras Faro está en segundo plano y comprueba los mismos resultados. Registra el modelo, las versiones del cliente y de la base, la red de cada recorrido y el tiempo hasta poder enviar. En redes con fallos, anota también si tuviste que tocar «Reintentar».
5. En la base, ejecuta `faro-server revoke` seguido del identificador del equipo de prueba. Comprueba que ese cliente vuelve a la pantalla de emparejamiento y que el mensaje sigue en la base.

Si Xcode está conectado por Wi-Fi, al apagar esa radio se interrumpe también la sesión de pruebas del Mac. Deja que Faro siga en el teléfono y comprueba la entrega en la base. En el registro de la base, la línea `resumed` del dispositivo indica los segundos de ausencia, los milisegundos hasta autenticar el socket y el número de intentos. Cuenta por separado las filas del texto de control con origen `iphone` en la tabla `messages` de la base de prueba. Repite la consulta tras la sincronización. Debe quedar una sola fila. El tiempo hasta que se habilita el campo se mide en el teléfono.

## Compilar y verificar Faro en Android

El cliente Android es la edición gratuita de GitHub y necesita una base Faro encendida. El cliente nativo se ha probado en redes privadas de laboratorio con una base Debian instalada desde el paquete y con el servidor nativo de macOS. Abre Faro y escanea o pega el código de la base. En Linux, ejecuta `faro-server status` para iniciar sesión en la red privada y `faro-server pair` para obtener el código. Usa la misma cuenta de Tailscale en ambos dispositivos.

Para compilar en macOS o Linux, instala la versión de Node de `.nvmrc`, JDK 21, la versión de Go de `native/tsnet/go.mod`, Android SDK 36, las herramientas de compilación 36.0.0 y NDK 27.3.13750724. Configura `JAVA_HOME` y `ANDROID_HOME`. Desde la raíz del repositorio, ejecuta lo siguiente.

```sh
npm ci
npm run build:android -w mobile -- debug
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

El APK de pruebas se instala como `com.faro.mobile.debug`. La edición de distribución usa `com.faro.mobile`. La compilación incluye arm64-v8a, armeabi-v7a y x86_64. Requiere Android 7.0 (API 24) o posterior. En Android 7–10 hace falta registrar una biometría fuerte para firmar las aprobaciones. Desde Android 11 también se puede usar el bloqueo de pantalla. Android Keystore custodia la llave de aprobación y protege el registro de emparejamiento.

En Android, cada pregunta conserva sus propios botones aunque llegue otra con opciones parecidas. Las preguntas privadas se abren dentro de Faro. Los avisos inmediatos se entregan con el permiso normal de notificaciones. Si la base sincroniza un recordatorio sin permiso para alarmas exactas, Android puede ajustar la hora de entrega. Añade `--check-notices` a la prueba del emulador para verificar los botones de dos preguntas y un aviso privado en el sistema. La prueba también edita, cambia de hora y cancela un recordatorio en la base y comprueba qué avisos quedan registrados en Android después de cada cambio.

Antes de firmar una nueva entrega, incrementa `faroVersionCode` en `mobile/android/gradle.properties`. El nombre de versión viene de `mobile/package.json`. Proporciona `FARO_ANDROID_KEYSTORE`, `FARO_ANDROID_KEY_ALIAS`, `FARO_ANDROID_STORE_PASSWORD` y `FARO_ANDROID_KEY_PASSWORD` en el entorno de distribución. Guarda la llave y su copia de recuperación en privado. [Versionado en Android](https://developer.android.com/studio/publish/versioning) · [Firma de aplicaciones](https://developer.android.com/studio/publish/app-signing)

```sh
npm run build:android -w mobile -- release
python3 mobile/scripts/package-android.py mobile/android/app/build/outputs/apk/release/app-release.apk \
  dist/android --previous /ruta/al/ultimo/Faro-Android.apk
```

Usa el APK oficial que ya tienen los usuarios como referencia. Para la primera entrega, sustituye `--previous …` por `--first-certificate HUELLA_SHA256`, con la huella obtenida de tu certificado público de distribución. El preparador verifica el identificador de la app, la firma, el incremento de versión, la alineación y las tres arquitecturas. Genera el APK y `SHA256SUMS` en un directorio nuevo. Utiliza el texto bilingüe de `RELEASE.md` para las notas de GitHub. Explica qué base hace falta y cómo actualizar sobre la instalación que conserva las claves.

Para ensayar el proceso con claves temporales, compila dos APK de distribución sin firmar con códigos crecientes y ejecuta `python3 mobile/scripts/test-android-release.py ANTERIOR.apk NUEVO.apk`. Añade `--serial emulator-PUERTO` para comprobar en Android que se mantiene el permiso de cámara y que el sistema rechaza una firma distinta y un retroceso de versión. Para probar además el chat y las claves del cliente, instala el APK de depuración anterior y añade `--upgrade-apk NUEVO-DEBUG.apk --check-approval` al recorrido de emparejamiento que se describe más abajo.

**Verificación en un Pixel emulado con Android 15.** Se probó el emparejamiento con Debian, la cancelación de una aprobación y una firma confirmada con el PIN del sistema. El verificador de la base aceptó la firma con la llave registrada y rechazó el mensaje modificado. Tras 70 segundos en Ajustes se conservó el borrador y SQLite registró un único mensaje. Revocar el teléfono desde Debian eliminó el enlace en el cliente. En la repetición transcurrieron 784 ms desde que Android reanudó la actividad hasta que se vació el campo de envío, o 933 ms desde la orden de abrir la app. Un recorrido anterior tardó 14,37 s desde esa orden mientras se ejecutaban otras compilaciones. Al reiniciar Debian con la app en segundo plano, el dispositivo conservó el emparejamiento y el borrador y el campo se vació a los 2263 ms de la reanudación. Añade `--restart-base` para probar ese caso. En macOS se repitió el recorrido con una base nativa de prueba. Tras 70 segundos fuera de Faro, el campo se vació a los 1027 ms de la reanudación. SQLite conservó un solo mensaje y la revocación llegó al Pixel. Las medidas corresponden a redes privadas de laboratorio. Quedan por validar Android físico, el cambio entre Wi-Fi y datos móviles, la llegada de avisos nuevos con la app cerrada y las actualizaciones con la firma de distribución.

En otro recorrido se instaló el APK de pruebas con código 2 sobre el código 1 ya emparejado. El proceso nuevo abrió el mismo chat con su historial y borrador, firmó una aprobación con la clave anterior y envió el texto pendiente. La base conservó un solo dispositivo y una copia de cada mensaje incluso después de revocar el acceso. Desde la orden de abrir el chat hasta observar el primer mensaje en SQLite pasaron 9,17 s en ese recorrido y 1,66 s al repetir con la versión 2 ya instalada. En ambas pruebas la base se reinició durante los 70 s en segundo plano. En otro ensayo con la variante de distribución y certificados temporales, Android conservó el identificador de instalación y el permiso de cámara, rechazó una firma distinta y un retroceso de versión, y mostró en la primera pantalla el requisito de base Mac o Linux y el comando de emparejamiento.

Para repetir el recorrido, desbloquea el emulador desechable, instala el APK de pruebas sin emparejar y ejecuta `python3 mobile/scripts/test-android-linux.py HOST emulator-PUERTO --ssh-config CONFIG_SSH --check-approval`. Proporciona el PIN del emulador mediante `FARO_QA_EMULATOR_PIN`. Con `--base-window --restart-base`, el ensayo lee el QR de la ventana de Debian, reinicia el servidor mientras Android está en Ajustes y retira el acceso desde la ventana. Añade `--screenshot RUTA` para guardar una captura del chat. La prueba nativa del almacén también comprueba que Android rechace datos cifrados copiados bajo el nombre de otro elemento.

En una instalación limpia del Pixel 7 emulado, se leyó el QR de la ventana de Debian, se canceló una aprobación y se confirmó otra con el PIN. Tras salir 70 segundos y reiniciar Debian, pasaron 1281 ms entre la reanudación de la actividad y el vaciado del campo de envío. Se comprobó el mensaje único en SQLite y la revocación desde la ventana del PC.

## Qué verá quien descargue Faro Mobile

La ficha debe explicar el requisito de la base **antes de instalar**. La descarga, la ayuda para configurar la base, el emparejamiento inicial y la restauración de compras deben poder abrirse antes de iniciar la prueba. La semana empieza mediante aceptación explícita después de verificar la primera conexión. Propuesta de textos para la versión que ya haya validado Linux:

| Superficie | Texto o contenido de la primera versión |
| --- | --- |
| App Store, primera captura en iPhone y en iPad | «Necesitas una base Faro en tu Mac, PC Linux o servidor». Mostrar la pantalla real de conexión junto al código que se obtiene en la base. |
| Descripción de la tienda, primeras líneas | «Usa Faro desde tu iPhone o iPad conectándolo a tu propia base Faro. Prueba la conexión y úsalo gratis durante siete días. Después, un pago único de por vida apoya el desarrollo del proyecto». Indicar el precio localizado donde corresponda. |
| Segunda y tercera capturas | Mostrar el mismo chat al volver desde el móvil y la Bitácora de la base conectada. Identificar las funciones que requieren un escritorio compatible. |
| Primera pantalla del cliente de cualquier canal | Explicar qué base hace falta y cómo conseguir el código. Ofrecer «Ya tengo mi base» y «Cómo preparar mi base». En Linux, se puede copiar el código desde la terminal. |
| Confirmación del inicio de la prueba y vencimiento | «Empieza tus siete días gratis. Después puedes desbloquear Faro Mobile de por vida con un único pago de [precio local] para apoyar el proyecto». Mostrar la fecha de finalización, el acceso que termina, «Comprar de por vida» y «Restaurar compra». |
| README y cada descarga de GitHub | Encabezar con el mismo requisito de base. Explicar que las ediciones GitHub para iOS/iPadOS y Android son gratuitas e incluyen uso indefinido. Enlazar firma, instalación, actualización y compatibilidad. |

La ficha de esta rama describe las bases probadas en el laboratorio. Verifica cada base anunciada con equipos físicos antes de enviar la ficha a revisión. En las notas de cada versión de GitHub, nombrar las bases compatibles con esa versión y ofrecer las instrucciones de instalación de la base antes del enlace de descarga móvil.

Los borradores de la ficha explican qué base hace falta en la primera línea, para qué sirve la semana y qué acceso se compra al terminar. El importe localizado se muestra al decidir la compra. Antes de enviarlos, comprobar que el binario entregado cumple esas condiciones y que la edición gratuita de GitHub se puede obtener desde una cuenta ajena al proyecto. [Descripción en español](../mobile/store/es-ES/description.txt) · [Descripción en inglés](../mobile/store/en-US/description.txt)

**Capturas de la versión de este PR.** Las imágenes muestran la primera apertura en simuladores iOS 27.2, antes del emparejamiento. La primera pantalla explica el requisito de la base Mac o Linux y dónde obtener el código en cada una. [iPhone mediano](capturas-mobile/iphone-mediano-base-es.png) · [iPhone grande](capturas-mobile/iphone-base-es.png) · [iPad de 13 pulgadas](capturas-mobile/ipad-base-es.png)

La compilación para dispositivos incluye TailscaleKit con WireGuard en Go. Antes de TestFlight o App Review, el editor responde en App Store Connect las preguntas sobre cifrado para los territorios elegidos. La compilación deja abierta la clasificación para que Apple pueda indicar qué documentación corresponde. El resultado se guarda en la cuenta del editor. [Procedimiento de Apple para declarar el cifrado](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/)

### Siete días y una compra para siempre

El cliente de tienda de este PR usa StoreKit 2. La edición de App Store está prevista como descarga gratuita con dos compras **no consumibles**. La primera, `7-day Trial`, tiene precio cero. La segunda desbloquea el cliente de por vida al precio de referencia de **4,99** y muestra el importe de StoreKit en la moneda de cada tienda. El vencimiento requiere que el usuario confirme una compra para continuar con las funciones del cliente. La prueba no genera un cargo automático. Dar instrucciones de restauración, atender reembolsos y conservar el acceso a emparejamiento, ayuda y restauración. Chats e historial permanecen en la base. Si la persona ya compró en iPhone o iPad con la misma cuenta de compras, restaurar el desbloqueo en el otro. [Directrices de Apple, apartado 3.1.1](https://developer.apple.com/app-store/review/guidelines/#in-app-purchase) · [Restauración con StoreKit](https://developer.apple.com/documentation/storekit/transaction/currententitlements)

Los identificadores son `faro.mobile.trial7` y `faro.mobile.lifetime`. El cliente comprueba que el primero sea gratuito y que ambos sean no consumibles. La fecha original del recibo verificado fija el vencimiento. Una compra pendiente conserva el acceso anterior. Un reembolso devuelve a la persona al tiempo de prueba restante, si lo hay. La edición GitHub usa el canal `github`. La compilación de producción selecciona `app-store` y comprueba ese mismo valor en la app y su extensión de avisos.

El catálogo de Xcode admite pruebas locales antes de registrar los productos en App Store Connect. Con la interfaz compilada, Capacitor sincronizado y TailscaleKit preparado, se pueden ejecutar las pruebas en una copia desechable del modelo de simulador elegido. El guion crea el simulador y lo retira al terminar.

```sh
xcrun simctl list devices available
bash mobile/scripts/test-store-ios.sh "$SIMULATOR_UDID"
```

Al desinstalar Faro en nuestro simulador, el catálogo local de Xcode pasó de una transacción a cero. La restauración con un recibo existente y la conservación de su fecha original se prueban en Xcode. Para publicar faltan configurar ambos productos en App Store Connect y comprobar en Sandbox una reinstalación real y dos dispositivos con la misma cuenta, además del cambio de base y la revisión de Apple. Concordar la ficha, las capturas y el precio localizado con las funciones del binario entregado. Proporcionar a App Review una base de demostración funcional con datos de muestra e instrucciones de emparejamiento.

### GitHub y firma

La nota de descarga de la edición gratuita de esta rama puede abrir con este texto.

> Para usar Faro en tu iPhone o iPad necesitas tu propia base encendida y accesible. Instala Faro en un Mac con Apple silicon o instala Faro Server en un PC o servidor Linux. Escanea el código de tu base para conectar el móvil. Esta edición de GitHub es gratuita por tiempo indefinido. Puedes compilarla y firmarla con tu cuenta de Apple. [Instalar el cliente](building.es.md) · [Elegir y conectar una base](plataformas.es.md)

Al publicar una versión, usa el enlace a la guía de su etiqueta y enumera las bases compatibles con esa versión.

- **iPhone y iPad.** Código del mismo tag y guía gratuita de firma personal con Xcode. Si se ofrece un IPA para volver a firmar, comprobarlo con una cuenta independiente. Una cuenta gratuita requiere renovar su perfil y puede carecer de ciertas capacidades de avisos. Mantener el flujo normal al abrir y reconectar. La edición GitHub omite la prueba de StoreKit y el bloqueo por pago. [Comparación de cuentas Apple](https://developer.apple.com/support/compare-memberships/)
- **Android.** APK gratuito firmado, exclusivamente en GitHub Releases. Publicar huella de certificado, SHA-256 y versión. Mantener la clave y una copia de recuperación, el identificador y un `versionCode` creciente. Verificar el registro de desarrollador que corresponda a cada mercado y la actualización desde el APK anterior. [Firma Android](https://developer.android.com/studio/publish/app-signing) · [Distribución externa](https://developer.android.com/distribute/marketing-tools/alternative-distribution)
- **Acceso público.** Antes de anunciar las descargas, verificar acceso anónimo al código, etiqueta y artefactos de publicación. Revisar la licencia de todo lo redistribuido, derechos de contribuciones y avisos incluidos. Excluir perfiles de desarrollo personales, identificadores de dispositivos y claves. La edición de GitHub se explica en la documentación del proyecto. Revisar el texto informativo del canal gratuito en la ficha según las reglas de cada tienda. [Licencia de Faro](../LICENSE.md) · [Términos de contribución](../CONTRIBUTING.md)

Para preparar la descarga gratuita de iPhone y iPad, ejecuta `mobile/scripts/build-ios.sh --sideload`. El resultado queda en `mobile/build/Faro-Mobile-GitHub.ipa`. Firma la IPA con tu propia cuenta de Apple. Esta edición usa avisos locales y actualiza al volver a la app. APNs requiere la configuración de firma con push.
