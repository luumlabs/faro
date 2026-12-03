<p align="right"><a href="privacy.md">English</a> · <b>Español</b></p>

# Privacidad

- Tu base guarda las conversaciones, la memoria y las rutinas en SQLite y conserva copias locales que rotan. Faro.app usa
  `~/Library/Application Support/Faro`. Faro Server independiente en macOS usa `~/Library/Application Support/Faro Server/data`.
  En Linux la ruta predeterminada es `~/.local/share/faro`, o `$XDG_DATA_HOME/faro` si has configurado esa variable.
  Docker Compose guarda los datos de la base en el volumen `data` y su clave de cifrado en `keys`. El escritorio aislado
  opcional guarda sus archivos en un volumen propio, `desktop-home`.
- El servicio HTTP de la base escucha en la interfaz local. Los dispositivos emparejados llegan a él por el túnel privado.
  El iPhone y el iPad protegen las credenciales de emparejamiento en el Llavero. Android cifra el registro de emparejamiento
  con una clave de Android Keystore. El cliente también puede guardar localmente lo que estás escribiendo para recuperar
  el borrador al volver. Conserva hasta 50 borradores durante un máximo de 30 días y excluye los chats de incógnito.
- Time Machine, las instantáneas APFS y otros programas de copias pueden conservar versiones anteriores de esa carpeta,
  incluso un chat de incógnito copiado mientras estaba abierto. Olvidar, terminar un chat de incógnito y *Borrar todo*
  limpian los datos de trabajo y las copias que gestiona Faro; no pueden borrar las copias que ya guardan esos otros
  programas. Faro no excluye tus datos de Time Machine. Tú eliges las exclusiones y cuánto guarda tu programa de copias.
- Luum Labs no opera ningún servicio que reciba tus conversaciones ni usa publicidad, telemetría o analíticas en Faro.
  La app de iPhone y iPad declara que su editor no rastrea ni recoge datos.
- La edición de App Store consulta a Apple los productos y las transacciones de tu cuenta de compras. Faro verifica el recibo en el dispositivo y conserva allí el vencimiento que usa su extensión de avisos. Las conversaciones y tareas siguen en tu base. La edición gratuita de GitHub funciona sin consultar tus compras.
- Estas funciones contactan con servicios externos cuando las utilizas.
  - El proveedor de modelo que eliges recibe la petición. Un modelo instalado en tu propia base puede procesarla allí.
  - tu saldo, cuando el chat muestra lo que queda del modelo: Faro se lo pregunta a OpenRouter (`GET /key`, y
    `GET /credits` solo si esa clave no dice nada) o a DeepSeek (`GET /user/balance`), con tu clave, y solo si el agente
    con el que hablas piensa con ese proveedor. La petición no lleva ningún mensaje ni recuerdo. Se hace al abrir el chat
    o cambiar de agente o de modelo, al acabar un turno, al cambiar tus proveedores o tus topes o al volver la conexión
    con tu base, nunca con un reloj, y como mucho una vez cada 90 segundos más o menos, salvo que pulses actualizar en la
    hoja de la lámpara; si falla, no se muestra nada. Los saldos de los demás proveedores llegan con las respuestas que ya pediste,
    o Faro suma lo que gastó;
  - En los chats ordinarios, los buscadores configurados y los índices públicos que Faro elige según el tema pueden recibir el texto de búsqueda.
    Al buscar en una comunidad concreta de Reddit, Faro puede enviar a la Wikipedia en español el nombre del tema para consultar su equivalente en inglés. Los hilos y los comentarios proceden del índice o archivo identificado en el resultado.
    En incógnito o con un modelo local, Faro envía ese texto únicamente a DuckDuckGo cuando necesita un buscador.
    El modelo local también puede consultar en el Mac los apartados incluidos del manual de Swift 6.4. Cuando bastan para la pregunta, la búsqueda se resuelve sin conexión.
    Al abrir una fuente externa, su editor recibe la dirección solicitada.
  - tus recuerdos (para indexarlos) y las búsquedas en la memoria, por Venice u OpenAI **solo cuando ese es el propio
    proveedor de tu agente principal** (nunca por otro proveedor que no elegiste para Faro, nunca en los chats de
    incógnito y nunca cuando usas un modelo en tu Mac o activas *Buscar por significado en esta Mac*);
  - tu voz cuando dictas, por Groq, Venice u OpenAI si conectaste uno, salvo que el dictado esté en Parakeet
    (instalarlo lo deja así) o en el reconocimiento de la propia Mac; y el texto que Faro lee en voz alta, por Venice u
    OpenAI si conectaste uno, salvo que hayas elegido las voces de la Mac, o por Groq si elegiste su voz (solo lee en
    inglés). Nunca en los chats de incógnito ni en los agentes con un modelo en tu Mac: esos usan el dictado y las voces
    de la Mac;
  - la descripción de una imagen que le pides crear a Faro, por Venice u OpenAI (o un servidor local que montes tú);
  - los sitios y servicios que le pides usar, y los conectores que añades;
  - Tailscale coordina la conexión privada entre tu iPhone, iPad o dispositivo Android y la base. Si activas los avisos
    push de Apple, la base envía a Apple el token de avisos del dispositivo, un aviso genérico y un contenido cifrado. El
    iPhone o el iPad emparejado puede descifrar el aviso para mostrarlo en la pantalla de bloqueo.
  - las descargas que pides: los modelos de dictado y de búsqueda por significado en la Mac (`bge-m3`) desde Hugging Face, Proton Mail Bridge y, si dices que sí, las
    herramientas de línea de comandos de Proton Pass y Drive, `uv` para los conectores en Python;
  - la búsqueda de una versión nueva en GitHub que hace la app instalada, cuya firma se comprueba con una clave que la
    app lleva dentro.
- Faro Server independiente cifra las credenciales que guarda. En macOS y Linux, la ruta predeterminada de su clave es
  `~/.config/faro/server.key`. Guarda una copia privada de la clave separada de los datos de la base. [Almacenamiento y recuperación del servidor](plataformas.es.md)
- En la app de escritorio instalada en el Mac, tus llaves de API, contraseñas y tarjetas están en un archivo cifrado cuya clave el Llavero de
  macOS solo entrega a la app firmada de Faro. Mientras desarrollas (`npm run app`) están en un archivo
  `secrets.dev.json` sin cifrar (solo legible por ti) en `~/Library/Application Support/Faro Dev`, separado de la app instalada, con el puerto 47822 por defecto. La app instalada traslada un archivo de secretos de desarrollo que haya quedado en su propia carpeta al almacén cifrado, comprueba la escritura y después elimina el archivo sin cifrar. Para el día a día, instala la
  [app descargada](../README.es.md#conseguir-faro) o [compílala tú](building.es.md#para-el-día-a-día).
- *Ajustes › Tus datos* exporta una copia de lo que Faro guarda de ti, o lo borra (tus contraseñas y tarjetas, el
  modelo y tus dispositivos vinculados se quedan).

## Acceso con la pantalla bloqueada y desinstalación

*Ajustes › Esta Mac › Usar la Mac con la pantalla bloqueada* es opcional y pide autorización administrativa. Instala
un servicio raíz, su instalador, una protección y su vigilante en `/Library/Application Support/Faro/LockedUse`, un
LaunchDaemon y un complemento de autorización. Guarda y amplía la regla `system.login.screensaver`; no cambia el
inicio de FileVault al arrancar. Quita el acceso protegido desde ese mismo panel antes de borrar Faro.app.
Tirar la app a la Papelera no retira esos componentes. Si ya borraste la app, ejecuta:

```bash
sudo "/Library/Application Support/Faro/LockedUse/FaroLockInstaller" recover
```

Restaura la regla guardada y retira los componentes instalados. Si falla, conserva la instalación y reinstala la
misma versión firmada de Faro para usar su panel de recuperación. No borres el complemento ni reinicies la base de
autorización a mano. [Rutas exactas y recuperación](../native/locked-use/README.md#quitar-y-recuperar).

La carpeta de datos, el elemento **Faro Safe Storage** del Llavero, el ítem de inicio y el supervisor opcional quedan
aparte de Faro.app. [Cómo quitarlos y qué copias se conservan](../SECURITY.md#uninstalling-faro).
