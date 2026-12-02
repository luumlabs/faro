<p align="right"><a href="README.md">English</a> · <b>Español</b></p>

<p align="center">
  <img src="desktop/build/icon.png" width="112" height="112" alt="Un faro dibujado a tinta, con un medio sol terracota sobre la orilla">
</p>

<h1 align="center">Faro</h1>

<p align="center">
  <b>Un asistente personal que vive en tu Mac o en tu base Linux. Puedes llevar la misma conversación en iPhone, iPad y Android.</b><br>
  Faro recuerda el hilo de lo que hablas y te pide permiso para las acciones que tú decidas.
</p>

<p align="center">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/licencia-AGPL--3.0-CDA855?style=flat-square" alt="Licencia: AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Linux%20%C2%B7%20iPhone%20%C2%B7%20iPad%20%C2%B7%20Android-444039?style=flat-square" alt="Bases macOS y Linux, clientes iPhone, iPad y Android">
</p>

Tu base guarda las conversaciones y la memoria. Faro gestiona tu correo y tu calendario, llega a tu presupuesto por conectores como YNAB y PocketSmith, y puede trabajar con un escritorio aislado. En el Mac también puede navegar y usar tus aplicaciones en segundo plano. Puedes conversar en el equipo o entrar desde el móvil por el túnel privado de Tailscale.

## Antes de instalar Faro Mobile

Necesitas **tu propia base Faro, encendida y accesible**. En un Mac con Apple silicon, la app Faro hace de base. En un PC Debian, abre **Base Faro**, conecta con Tailscale y elige **Vincular un dispositivo**. Desde el iPhone, iPad o Android, escanea el QR para abrir el mismo chat. En esta rama puedes administrar Faro Server desde la terminal de un Mac, un servidor Debian o un contenedor Linux. Los clientes de GitHub son gratuitos por tiempo indefinido. [Instalar en Mac](docs/building.es.md) · [Faro Server para Mac](docs/plataformas.es.md#faro-server-desde-la-terminal-de-un-mac) · [Instalar en Linux y emparejar el móvil](docs/plataformas.es.md#emparejar-desde-el-escritorio-debian)

La edición prevista para la App Store dará siete días gratis desde que conectes tu base y elijas empezar la prueba. Después podrás apoyar Faro con un **pago único de 4,99 USD de por vida**, al precio de tu tienda. Android se distribuirá exclusivamente en GitHub. [Hoja de ruta](ROADMAP.es.md)

## Conseguir Faro

Elige primero dónde se guardarán tus conversaciones. Los instaladores disponibles para cada versión se reúnen en las [versiones](https://github.com/luumlabs/faro/releases).

| Equipo | Instalación |
| --- | --- |
| Mac con Apple silicon | Si la versión incluye el ZIP de Mac, ábrelo y mueve Faro a Aplicaciones. También puedes [compilar la app firmada](docs/building.es.md#para-el-día-a-día) o [ejecutar solo el servidor](docs/plataformas.es.md#faro-server-desde-la-terminal-de-un-mac). |
| PC Debian | Instala los paquetes `faro-server` y `faro-base-desktop` para tu arquitectura. Abre **Base Faro** para conversar o vincular el móvil. [Guía del escritorio](docs/plataformas.es.md#emparejar-desde-el-escritorio-debian) |
| Servidor o contenedor Linux | En Debian basta el [paquete del servidor](docs/plataformas.es.md#instalar-faro-server-en-debian). Para contenedores, [inicia la base con Docker Compose](docs/plataformas.es.md#iniciar-la-base-con-docker-compose). |
| iPhone o iPad | Descarga `Faro-Mobile-GitHub.ipa`, la edición gratuita. [Instalar el IPA por USB desde Linux, Mac o Windows](docs/building.es.md#instalar-el-ipa-de-github) · [Compilar con Xcode](docs/building.es.md#compilar-con-xcode) · [Primera apertura en iPhone](docs/capturas-mobile/iphone-mediano-base-es.png) · [iPad](docs/capturas-mobile/ipad-base-es.png) |
| Android | Descarga `Faro-Android.apk` desde GitHub y ábrelo en el teléfono. Al actualizar, instala el APK sobre la versión anterior para conservar el emparejamiento. [Cliente Android](docs/plataformas.es.md#compilar-y-verificar-faro-en-android) |

## Qué hace diferente a Faro

- **Solo Faro, sin ruido de múltiples agentes.** Un único asistente para todo — tu día, navegación, apps de la Mac,
  correo y memoria — sin tener que crear ni gestionar agentes aparte.
- **Un chat continuo con ramas por tema.** El tronco reúne tu conversación en orden. Si mencionas otro tema,
  Faro contrasta las siguientes pistas con tu historial antes de cambiar de contexto. Puedes corregirlo con
  «me refiero al huerto» o tocar una rama para hablar solo de ella. Cada rama conserva su contexto, compactación y caché.
- **Memoria viva y dossier personal diario.** Más allá de notas sueltas, Faro mantiene un grafo bi-temporal con
  búsqueda híbrida local (FTS5 + embeddings locales `bge-m3` + Personalized PageRank) y consolidación diaria que
  organiza tus gustos, personas y proyectos con evidencia explícita. Puedes verlo y editarlo en *Ajustes › Lo que Faro
  sabe de ti*, y si le pides olvidar algo lo borra de verdad de memorias, dossier, resúmenes y títulos de ramas.
- **Navega por ti**, en su propio navegador. Lo ves en vivo, tomas el control (por ejemplo ante un CAPTCHA o inicio de
  sesión) y se lo devuelves.
- **Usa las apps de tu Mac** en segundo plano por accesibilidad, manteniendo el ratón y el teclado libres. `Esc` lo
  detiene al instante.
- **Solo paga con tu sí.** Paga en el momento con Face ID o Touch ID, o autoriza un encargo por adelantado con tope y
  fecha límite. Contraseñas y tarjetas viven en un Cofre cifrado que el modelo nunca ve.
- **Tu dinero, desde tu app de presupuestos.** Conecta YNAB o PocketSmith, cada uno con su inicio de sesión oficial, y
  pregúntale a Faro por tu presupuesto en el chat; Faro no tiene una pantalla de dinero propia. Las respuestas pueden
  llegar como gráficas interactivas dibujadas a mano o como láminas, y los artículos se abren en un lector dentro del
  chat.
- **Trabaja mientras no estás.** Rutinas, seguimientos y una Bitácora serena con lo que pide tu mano, lo que hizo y lo
  que viene hoy.
- **Privado por diseño.** Sin cuenta, sin telemetría y compatible con cualquier modelo, incluso uno 100 % local en tu
  Mac.

## Modelo de seguridad

- **Cada acción tiene un nivel de riesgo.** El modo y las reglas que eliges deciden qué pregunta antes; pagar, guardar
  secretos y ampliar permisos exigen Face ID o Touch ID.
- **El modelo nunca ve tus secretos.** El Cofre rellena contraseñas y tarjetas solo en el dominio correspondiente; los
  códigos de verificación van directos al campo que los pidió.
- **El contenido externo no da órdenes.** Páginas web, correos y archivos se tratan siempre como información, nunca como
  instrucciones.
- **Sin puertos públicos.** El servidor escucha en la interfaz local de la base. El iPhone, iPad o Android emparejado se conecta por el túnel privado de Tailscale.

Más detalles: [modelo de seguridad](docs/security-model.es.md) · [privacidad](docs/privacy.es.md) ·
[cómo funciona](docs/how-it-works.es.md) · [funciones](docs/features.es.md) ·
[avisar de una vulnerabilidad](SECURITY.md)

## Elegir un modelo

Eliges tu modelo al abrir Faro por primera vez o cuando quieras en *Ajustes › Modelo de IA*.

| Proveedor | Cómo se conecta |
|---|---|
| Anthropic, OpenAI, Google Gemini, DeepSeek, Venice, Groq, xAI Grok | Llave de API (o inicio de sesión OAuth oficial donde exista) |
| ChatGPT | Inicias sesión con tu cuenta de ChatGPT |
| OpenRouter | Inicias sesión con tu cuenta o pegas una llave |
| Modelo local en tu Mac | Ollama, LM Studio o llama.cpp — nada sale de tu Mac |

En **Ajustes → Modelo de IA → Anthropic**, pulsa **Iniciar sesión en Claude Code** para usar tu suscripción en el cliente oficial instalado en la base. En una terminal de la base también puedes ejecutar `faro-server claude login`. Después abre `claude` en la carpeta con la que quieras trabajar. Para continuar en tu móvil, escribe `/remote-control` en esa sesión y selecciona **Abrir mis sesiones de Claude Code** en Faro. El chat de Faro usa la clave de API que configures por separado. [Instalación](https://code.claude.com/docs/en/setup) · [Acceso desde el móvil](https://code.claude.com/docs/en/remote-control)

Puedes configurar topes diarios o mensuales de gasto y conectar más de 50 servicios externos mediante MCP. El diseño de
caché de prompt por proveedor está en [docs/models.es.md](docs/models.es.md).

## Compilar desde el código

La app de escritorio de Apple funciona en Macs con Apple silicon y macOS 14 o posterior. El cliente de iPhone y iPad requiere iOS o iPadOS 18.1 o posterior. Para compilar esas aplicaciones, la guía utiliza una Mac con macOS 15.6 o posterior, Xcode 26 o posterior, Node 26 y Go 1.27.3 o posterior. [Compilar las apps de Apple](docs/building.es.md)

Para compilar Faro Server en Linux, sigue la [guía de Debian y Docker](docs/plataformas.es.md#instalar-faro-server-en-debian). La [guía de Android](docs/plataformas.es.md#compilar-y-verificar-faro-en-android) incluye el SDK, el túnel y el APK. Para compilar el código JavaScript del proyecto desde la raíz, usa el archivo de dependencias fijadas.

```bash
npm ci
npm run build
```

## Preguntas frecuentes

<details>
<summary><b>¿Qué equipo tiene que quedar encendido?</b></summary>

El equipo que elegiste como base. Puede ser tu Mac, tu PC Linux o el servidor que ejecuta Faro en un contenedor. El móvil necesita que esa base esté encendida y accesible para enviar mensajes y recibir respuestas.

</details>

<details>
<summary><b>¿Qué datos salen de mi base?</b></summary>

Si eliges un proveedor de modelos externo, recibe la petición. Un modelo local puede procesarla en la base. El túnel, los conectores, el dictado y los avisos pueden contactar con sus respectivos servicios según tu configuración. [Privacidad por función](docs/privacy.es.md)

</details>

<details>
<summary><b>¿Puede gastar dinero por su cuenta?</b></summary>

Nunca sin una aprobación tuya explícita con Face ID o Touch ID: una confirmación puntual, un encargo aprobado por
adelantado con tope y caducidad, o una tienda de confianza con límites definidos por ti.

</details>

<details>
<summary><b>¿En qué idiomas está disponible?</b></summary>

Español e inglés.

</details>

## Gracias

Faro se apoya en proyectos de código abierto como Electron, React, Vite, Capacitor, Tailscale, Model Context Protocol
SDK, llama.cpp, node-llama-cpp, sherpa-onnx, Cua Driver, open-computer-use y Hermes Agent. Cada
componente y su licencia figuran en [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Licencia

[AGPL-3.0-only](LICENSE.md), © 2026 Luum Labs, con términos adicionales sobre el nombre y el icono de Faro en
[`NOTICE.md`](NOTICE.md) ([`TRADEMARKS.md`](TRADEMARKS.md) los explica en palabras sencillas). Las contribuciones se
rigen por [`CONTRIBUTING.md`](CONTRIBUTING.md).
