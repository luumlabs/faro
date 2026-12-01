<p align="right"><a href="features.md">English</a> · <b>Español</b></p>

# Lo que hace Faro, en detalle

- **Lee lo que le pasas, y te escucha.** Adjunta un PDF, un documento de Word, una hoja de cálculo o una foto. Mantén
  pulsado para hablar y escucha la respuesta. Pulsa <kbd>⌥</kbd> <kbd>Espacio</kbd> en cualquier sitio de la Mac para
  una pregunta rápida. Cuando una tabla, una gráfica o unas diapositivas lo dicen mejor, eso es lo que recibes.
- **Enseña su trabajo.** Faro pone una imagen en el chat para enseñar cómo hizo un paso, comparar un antes y un
  después, o explicar algo: lo que mostró su navegador o tu Mac, una imagen que ya estaba en el chat, o una de un
  enlace o un archivo seguros. Las gráficas son de barras, líneas, circulares y más, y también jerarquías, calendarios,
  matrices 2×2 y diagramas de flujo. Las láminas tienen diseños para una imagen con puntos, fichas, pasos, antes y
  después, un destacado, una galería y enlaces, y una lámina que te pide elegir te deja contestar con tus palabras en la
  propia lámina.
- **Te dice lo que queda del modelo.** Una lamparita en la cabecera del chat muestra, para el modelo que usas, lo que
  queda de tu saldo o tu cupo donde el proveedor lo dice (Faro se lo pregunta a OpenRouter y a DeepSeek; Venice lo manda
  con sus respuestas), lo que te queda de tus topes, o lo que Faro ha gastado hoy y este mes. Si nada lo dice, nada se
  inventa. Qué se pregunta y cuándo está en [privacidad](privacy.es.md).
- **Te trae archivos de tu Mac.** Pídele una foto, un video, un audio o un documento y Faro lo busca con Spotlight y en
  tu fototeca de Fotos, los más nuevos primero, por palabras, tipo y fecha. Te lo pasa en el chat: una foto se ve como
  la foto misma (también una HEIC del iPhone), un video se reproduce ahí y se abre en grande, un audio suena en su fila,
  y cualquiera se puede guardar, o compartir desde el iPhone o el iPad. Nunca busca en los datos de Faro, tus llaves,
  tu correo, tus navegadores ni las carpetas ocultas.
- **Un especialista cuando un tema vuelve.** Cuando le llevas a Faro una y otra vez el mismo tema (viajes, cocina, una
  afición tuya), te propone una sola vez un agente especialista para él: una tarjeta en la Bitácora con su emblema
  dibujado a mano (que luego lo acompaña en tu equipo), lo que podrá usar y sus instrucciones. *Crear* hace exactamente
  ese agente y abre su chat; *No, gracias* no se vuelve a preguntar para ese tema. Faro mira una vez al día mientras no
  estás, solo lo que escribiste en tus chats con él (nunca un chat de incógnito ni lo que decía una página o un
  correo), y su única llamada al modelo cuenta en lo que gasta por su cuenta.
- **Títulos cortos para los chats.** Faro le da a cada chat un título corto después de su primera respuesta y solo lo
  cambia cuando el tema cambia de verdad. Si le cambias el nombre a un chat en la hoja de sesiones, en la Mac, el
  iPhone o el iPad, Faro ya no lo toca. Lo que le pediste olvidar, y lo que llegó de un chat de incógnito, nunca llega
  a un título.

## Encargos largos y control

- **Un progreso que no se pierde.** Mientras Faro trabaja en algo largo, el chat muestra el paso en que está, qué está
  hecho y qué falta. Un resumen corto (el objetivo, lo hecho y lo pendiente, el último paso que comprobó) se guarda con
  el chat, así que sobrevive a los resúmenes de una conversación larga y a un reinicio.
- **Mensajes mientras trabaja.** Lo que escribes mientras Faro trabaja le llega en su siguiente paso, nunca por delante
  de un paso que tienes que aprobar. Varios mensajes seguidos se contestan juntos en un solo turno, con sus adjuntos,
  también después de un reinicio.
- **Pasar el control.** Cuando coges el navegador o la Mac, o Faro te los pasa (un CAPTCHA, un código), un control que
  olvidas no se queda para siempre. Una franja con *Devolver control* se ve mientras lo tienes, y a los 10 minutos sin
  actividad dice que llevas un rato con él. Un control del navegador que nadie tocó en 30 minutos se devuelve solo; el
  de la Mac, a los 15 minutos sin actividad y cuando llevas un minuto sin tocar el teclado ni el ratón (nunca mientras
  puedas estar usándola). Ninguno dice que el encargo está hecho. Un control retenido en un chat no paraliza los demás.

## Voz, imágenes, plugins y conexiones

- **Mantén pulsado para hablar**, en la conversación o en el panel de <kbd>⌥</kbd> <kbd>Espacio</kbd>. La app graba, el
  servidor transcribe con el motor elegido y el resultado se envía como mensaje. Contestar en voz alta es un ajuste,
  apagado hasta que lo enciendas, y cada respuesta tiene un botón «Escuchar».
- **Motores.** Faro elige uno según lo que tengas conectado. Para dictar: Groq, Venice, OpenAI, un servidor local
  compatible con OpenAI (whisper.cpp, speaches) o el reconocimiento de macOS en el propio equipo (`native/voice`). Para
  hablar: Venice (Kokoro), OpenAI, un servidor local (Kokoro-FastAPI) o las voces de la Mac; y Groq (Orpheus), solo en
  inglés y solo si eliges su voz.
- **Dictado en la Mac.** En *Ajustes › Cómo trabajo* puedes instalar el modelo Parakeet (670 MB): lo que dices se
  transcribe en tu Mac y no sale de ella, y el iPhone y el iPad lo usan también. Entiende español e inglés, y otros
  idiomas europeos, con su puntuación, y sabe solo en cuál hablas. Un modelo anterior, SenseVoice (240 MB; inglés,
  chino, japonés, coreano y cantonés, sin español), sigue funcionando donde esté instalado. Faro baja solo los archivos
  fijados de cada modelo, comprueba el tamaño y el SHA-256 de cada uno, y cada dictado corre en un proceso propio, en
  su caja y sin red.
- **Imágenes**: `image_generate` con Venice, OpenAI o un servidor local. Las gráficas, las tablas y las diapositivas
  las dibuja la interfaz.
- **Adjuntos**: PDF, Word y parecidos (`.docx`, `.doc`, `.odt`, `.rtf`), hojas de cálculo (`.xlsx`, `.csv`, `.tsv`),
  texto y páginas web guardadas, junto a las fotos. Los programas y los archivos comprimidos se rechazan; nada de un
  archivo se ejecuta nunca. Un documento cuenta como contenido de fuera, aunque lo hayas adjuntado tú.
- **Plugins** (`<datos>/plugins/<nombre>/plugin.json`): instrucciones que los agentes leen, más herramientas en
  JavaScript. Los agentes los crean con `plugin_create`. Faro trae «Clima» y «Resumen de la mañana».
- **Conexiones**: una galería de más de 50 servicios (`server/src/services/connectors.json`). Los que admiten OAuth
  con registro dinámico se conectan en un clic: Faro se registra, tú inicias sesión en tu navegador y los accesos
  quedan en el almacén de secretos de Faro, renovados solos. Otros piden una llave, o un cliente OAuth que creas tú.
  Cualquier servidor MCP se puede añadir por su dirección. Para conectores en Python, Faro descarga una versión fija de
  `uv` y la comprueba contra la suma que lleva dentro.
- **Proton**: se conecta conversando. Faro descarga y verifica Proton Mail Bridge (hash fijado, firma y notarización),
  lo instala solo después de tu sí y fija el certificado de Bridge. Si dices que sí, también descarga las herramientas
  de línea de comandos de Proton Pass y Drive, comprobadas contra los hashes que lleva. Tu contraseña de Proton nunca
  pasa por Faro.
- **Apps de Apple** (`server/src/tools/apple.ts`): buscar, leer, redactar y enviar correo (en «Pregúntame antes» la
  tarjeta de aprobación enseña los destinatarios, el asunto y el texto completo; en Automático, si no dijiste si
  mandarlo ya o enseñártelo antes, al agente se le pide que te lo pregunte en el chat: es el agente siguiéndote, no un
  candado), contactos por su nombre («mamá»), notas, Atajos,
  leer el historial de Mensajes (necesita Acceso total al disco) y enviar un iMessage. Si macOS niega un permiso, el
  error dice qué interruptor activar.
- **Dinero**: los datos del banco llegan por SimpleFIN (Estados Unidos y Canadá), Enable Banking o GoCardless (Europa y
  Reino Unido; GoCardless solo para cuentas que ya existían), Pluggy (Brasil) o Akahu (Nueva Zelanda), en solo lectura.
  Se guardan cifrados, y tú decides si Faro no ve nada, solo saldos, o saldos y movimientos. Actual Budget se instala en
  un clic, en un motor de contenedores que ya tengas en marcha o dentro de la caja de Faro, y se abre en una ventana al
  lado del chat. Cuando Faro revisa tus movimientos y no consigue dejar uno resuelto, espera más cada vez antes de
  volver a intentarlo con ese, se detiene tras tres intentos que no resuelven nada y dice que la revisión necesita
  atención, y vuelve a empezar cuando llega un movimiento nuevo, respondes o pulsas *Revisar ahora*.
- **El Cofre**: busca tus cuentas guardadas por nombre o clase y edita una (una contraseña nueva, el usuario, los
  sitios, los agentes permitidos) sin que nunca se muestre el secreto guardado. En el iPhone y el iPad lo firma Face ID,
  y un teléfono no puede ampliar qué agentes usan una ficha.

## Memoria

1. **Un perfil** con lo que Faro sabe de ti, siempre en el prompt. Se reconstruye de noche a partir de los hechos
   seguros, sin llamar a ningún modelo. Las correcciones actualizan sus líneas generadas y conservan tus secciones escritas.
2. **Recuerdos** atómicos, con su tipo, su importancia y su origen (lo dijiste tú, Faro lo vio o Faro lo dedujo).
   Cuando están disponibles, conserva la fuente y las palabras que los respaldan. Repetir una fuente no es una
   prueba nueva; la procedencia histórica que falta no se inventa. La recuperación es híbrida: FTS5 de SQLite más
   embeddings del propio proveedor de tu agente principal cuando los ofrece (bge-m3 en Venice, text-embedding-3-small
   en OpenAI o bge-m3 en tu propio Ollama en esta Mac), o de **Buscar por significado en esta Mac** (*Ajustes › Modelo
   de IA*, un modelo bge-m3 gratuito de 635 MB que corre dentro de Faro sin sacar nada de la Mac), ponderados por
   relevancia, importancia, confianza y antigüedad, cinco como mucho. Tus recuerdos nunca van a un segundo proveedor que
   no elegiste para Faro. Si un proveedor en la nube no tiene saldo, rechaza la clave o se queda sin clave que mandar,
   Faro lo pone en pausa (una hora, luego más, hasta un día), te lo dice una sola vez en la Bitácora y usa el modelo de
   la Mac si lo activaste o busca por palabras mientras tanto.
   Las respuestas explícitas de autenticación se excluyen del aprendizaje y de la recuperación automática como memoria o habilidad;
   los registros originales siguen disponibles para su administración.
3. **Reflexión**: un rato después de que una conversación queda en silencio, una pasada en segundo plano convierte lo
   nuevo en recuerdos, un episodio (qué pasó, qué sigue abierto), lecciones para el cuaderno del agente y seguimientos.
   Solo tus propias palabras se registran como afirmaciones tuyas; las observaciones y las inferencias se distinguen de ellas.
4. **Habilidades**: los procedimientos propios de cada agente, que él mismo escribe, mejora, fusiona y archiva
   mientras trabaja. Puedes gestionarlas en el chat: «Enséñame tus habilidades archivadas», «Recupera X»,
   «Qué cambió en X» o «Deshaz ese cambio en X». Faro usa el historial conservado; mantiene y explica los cambios posteriores incompatibles.
   Faro las mantiene cortas: pasado 8 KB se le aconseja a una habilidad pasar su detalle a `references/` (guardarla
   nunca se rechaza). La pasada semanal que archivaba lo que nadie usó, juntaba las duplicadas y recortaba las líneas
   repetidas está apagada, porque podía reescribir una habilidad que tú le enseñaste.
5. **Compactación** de las conversaciones largas en un resumen acumulado. Faro puede consultar resultados de herramientas
   conservados cuando los necesita, con las mismas reglas de privacidad y olvido. Las referencias indican intentos; el éxito requiere comprobación.
6. **Olvidar de verdad**: una sola lista nombra cada sitio que puede repetir lo que Faro aprendió, y olvidar los limpia
   todos. Tus propios mensajes son tuyos: los borras tú. Archivar conserva una habilidad para más adelante;
   recuperarla o deshacer un cambio no anula una petición explícita de olvidar su contenido.
