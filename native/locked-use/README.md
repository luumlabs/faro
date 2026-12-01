# Acceso protegido de Faro en macOS

Se activa desde **Ajustes → Esta Mac → Usar la Mac con la pantalla bloqueada** en la app de escritorio firmada (en inglés: *Settings → This Mac → Use the Mac with the screen locked*). Faro instala un servicio, un complemento de autorización y dos procesos de protección. macOS pide autorización administrativa. Accesibilidad y Grabación de pantalla se conceden a Faro. Accesibilidad y Monitorización de entrada se conceden a Faro Guardian.

El perfil inicial sólo permite la prueba desde Ajustes. Comprueba una ventana desechable con un clic real, captura de ScreenCaptureKit y una entrada temporal del Llavero de inicio de sesión. Después de volver a la pantalla de bloqueo, la persona entra de forma normal y confirma la cobertura antes de habilitar el servicio. El informe nativo vincula el resultado a la versión exacta de macOS y las huellas de los componentes instalados. El servicio verifica la huella firmada de Faro, su cliente nativo y Faro Guardian. Una actualización que cambie esas huellas requiere configurar el acceso de nuevo. Para desactivar y quitar el servicio se usa el mismo panel.

## Alcance

- El servicio concede un permiso de un solo uso a una ejecución y conversación de Faro firmadas, en la sesión gráfica del usuario autorizado. Primero exige evidencia reciente de las dos protecciones y de las pantallas conectadas.
- Durante la ejecución, el visor autenticado puede acompañar la tarea de su conversación. El visor requiere una concesión activa. La entrada física, la pérdida de protección o el fin del encargo revocan el acceso y solicitan el bloqueo.
- Las acciones protegidas usan Accesibilidad, entrada y captura dentro de `macctl`. Este proceso puede detener el envío y acreditar que terminó. El modo habitual puede seguir usando el adaptador Cua Driver. El navegador interno mantiene su propia sesión.
- El instalador conserva las ramas anteriores de la política. Si otra app cambia esa política, Faro suspende el acceso protegido y exige reconciliar la instalación. El inicio de sesión previo a una sesión gráfica y el arranque de FileVault quedan fuera del alcance.

## Quitar y recuperar

Antes de borrar Faro.app, quita el acceso desde el mismo panel de Ajustes. Tirar Faro.app a la Papelera no retira el
servicio raíz ni el complemento de inicio de sesión. Si la app ya no está, el instalador permanece en su carpeta:

```bash
sudo "/Library/Application Support/Faro/LockedUse/FaroLockInstaller" recover
```

El recuperador desactiva y espera al servicio cuando está vivo; si ya terminó, comprueba que no quede trabajo sin
liberar. Restaura la regla guardada `system.login.screensaver`, quita los derechos `com.faro.locked-use.remote` y
`com.faro.locked-use.load-check`, descarga y borra `/Library/LaunchDaemons/com.faro.locked-use.broker.plist`, retira
`/Library/Security/SecurityAgentPlugins/FaroLockAuth.bundle` y borra `/Library/Application Support/Faro/LockedUse`
(servicio, instalador, `Faro Guardian.app`, configuración e informes). No cambia el inicio de FileVault al arrancar.
macOS gestiona la retirada de su propia copia del complemento en caché. La carpeta de preparación
`/Library/Application Support/FaroLockedUseStaging` puede conservar el archivo de bloqueo de la instalación.

Si falla por una política cambiada o trabajo sin liberar, conserva los archivos y reinstala la misma versión firmada
para usar su panel de recuperación. No borres el complemento ni reinicies la base de autorización a mano.

Después de salir de Faro, desactiva su ítem en *Ajustes del Sistema › General › Ítems de inicio y extensiones*. Si
instalaste el supervisor, `bash scripts/uninstall-supervisor.sh` lo quita. Sin repositorio, sigue los
[comandos de limpieza manual](../../SECURITY.md#uninstalling-faro). Para descartar tus datos, borra en Finder
`~/Library/Application Support/Faro`: incluye conversaciones, secretos cifrados, modelos, registros y el túnel privado,
y borrarla desvincula esta Mac de tu teléfono. El elemento **Faro Safe Storage** sigue aparte en el Llavero de inicio
de sesión; bórralo en Acceso a Llaveros solo si ya descartaste todos los datos cifrados que quieras restaurar.
Time Machine y otras copias externas conservan sus propios historiales.

## Removal and recovery

Remove protected access in Faro's settings before deleting the app. If the app is already gone, the `recover`
command above uses the installed signed tool to drain work, restore the recorded authorization rule and remove the
daemon, plug-in and components. If recovery fails, preserve the installation and reinstall the same signed Faro
version for its recovery panel; do not delete the plug-in or reset authorization rules by hand. See
[Security: uninstalling Faro](../../SECURITY.md#uninstalling-faro) for exact installed paths and the separate cleanup
of data, Keychain, supervisor and login item.

## Construcción

`bash native/locked-use/build.sh` genera y firma los componentes. `bash native/macctl/build.sh --test` compila el cliente y ejecuta sus pruebas. `swift test --package-path native/locked-use` ejecuta las pruebas del servicio y del vigilante después de generar las fuentes. Los scripts de compilación no instalan componentes del sistema. El empaquetado de escritorio usa la misma identidad Apple para la app y su complemento.

`prepare.py` comprueba el contenido de [upstream.json](upstream.json), genera el código fuente y aplica [los parches de Faro](patches/). La base de autorización, protección y recuperación procede de [open-computer-use](https://github.com/iFurySt/open-computer-use/tree/1263960a888e77297e551b560206bd44fd1b53e5) y conserva su [licencia MIT](vendor/ocu/LICENSE). Faro aporta el canal firmado, la integración del runtime, la configuración y su propia prueba de activación. La solicitud de bloqueo y parte de la entrada dirigida dependen de interfaces de macOS cuya disponibilidad se comprueba en tiempo de ejecución.

El diseño de referencia público describe el uso durante el bloqueo en ChatGPT. [OpenAI Locked Use](https://learn.chatgpt.com/docs/computer-use#locked-use). La API para el complemento pertenece a macOS. [Apple Authorization Plug-ins](https://developer.apple.com/documentation/security/extending-authorization-services-with-plug-ins).
