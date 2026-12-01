<p align="right"><a href="security-model.md">English</a> · <b>Español</b></p>

# Modelo de seguridad

Un agente que actúa por ti solo vale la pena si puedes confiarle tus cosas. Faro está hecho sobre una idea: **el
modelo decide qué hacer, pero nunca tiene en la mano lo valioso, y nunca tiene la última palabra sobre el dinero.** Eso
lo hace cumplir el servidor de tu Mac, en código, diga lo que diga el modelo.

## Qué ve el modelo y qué no ve nunca

| El modelo ve | El modelo no ve nunca |
|---|---|
| Lo que escribes y los documentos que adjuntas | Tus contraseñas ni los números de tus tarjetas |
| Las páginas, los correos y las ventanas que lee para hacer el encargo | Los códigos de un solo uso que escribes tú en la página |
| Los recuerdos que vienen al caso en ese mensaje | Una contraseña que escribes en el chat como contraseña: va al Cofre y sale de la conversación |
| Tus saldos y movimientos, solo hasta donde tú permitas | Las credenciales de tu banco, las llaves de API ni los tokens de sesión |
| Los nombres de tus cuentas guardadas: etiqueta, sitio, usuario, últimos cuatro dígitos | Lo que enseña la página de un gestor de contraseñas: se tapa en lo que lee, y ahí no hay capturas |

Con un modelo en la nube, la columna izquierda viaja al proveedor que elegiste. Con un modelo en tu Mac, nada sale de
ella.

Faro reconoce una contraseña en el chat en tu Mac, sin preguntarle a ningún modelo, por cómo está escrita: con una
etiqueta como «contraseña:», o un correo con la contraseña en la línea siguiente. Una contraseña dicha de pasada, sin
nada de eso, le llega al modelo como cualquier otro texto. Lo seguro es guardarla en *Ajustes › Contraseñas y
tarjetas*.

## El Cofre

Tus contraseñas y tarjetas viven en el Cofre: un archivo cifrado cuya clave el Llavero de macOS solo entrega a la app
firmada de Faro. El modelo conoce una cuenta por su nombre, su sitio y su usuario; nunca por su secreto. Cuando una
página pide iniciar sesión, el Cofre rellena el campo él mismo, y solo si el sitio es el de la cuenta guardada, el
campo es del tipo que toca y la puerta de permisos lo dejó pasar. Nadie vuelve a leer ese valor. Funciona en el
navegador de Faro y también cuando Faro maneja Chrome o Safari en tu Mac: ahí el ayudante comprueba otra vez el origen
de la página justo antes de escribir, solo acepta https y, si la página cambió, no escribe.

Lo que una página oculta sigue oculto. Un valor tapado en una lectura no se puede teclear después, ni entero ni por
trozos. En la página de un gestor de contraseñas el agente no recibe capturas, porque los píxeles no se pueden tapar.

Pagar sigue el mismo patrón. Faro pide una autorización con el total exacto; vale una vez, durante 20 minutos y solo en
ese sitio. Entonces el Cofre rellena la tarjeta.

## Permisos por niveles

Cada acción con efectos la describe el servidor, no el modelo, como una acción con su nivel de riesgo:

| Nivel | Ejemplos | Automático (por defecto) | «Pregúntame antes» |
|---|---|---|---|
| 0 · mirar | buscar, leer páginas, ver saldos, mirar una app | lo hace | lo hace |
| 1 · reversible | escribir en un formulario, crear un recordatorio, pulsar en una app | lo hace y queda anotado | lo hace y queda anotado |
| 2 · sale de tus manos | enviar un mensaje o un formulario, borrar, la terminal, apps sensibles | lo hace | te pregunta |
| 3 · dinero | pagar | te pregunta, con Face ID o Touch ID | te pregunta, con Face ID o Touch ID |
| 3 · credenciales | iniciar sesión con el Cofre | lo hace | te pregunta, con Face ID o Touch ID |

- **Automático** es el modo por defecto: Faro hace las cosas y solo enseña una tarjeta para el dinero, para los
  secretos del propio Faro por la terminal y para unas pocas cosas que siempre decides tú: un cambio en tu calendario
  de Apple, dejar que un agente llegue al trabajo de otro, cualquier acción de un conector que añadiste (salvo el
  conector de Proton del propio Faro) y un CAPTCHA, que Faro te pasa a ti. Lo delicado o poco claro, al agente se le
  pide que lo aclare con una frase en el chat al recibir el encargo («¿lo mando ya o te lo enseño antes?»); es el
  agente siguiéndote, no un candado. **«Pregúntame antes»** está a un interruptor de distancia.
- **«Enséñamelo antes» lo dices cuando quieras.** Faro lo prepara, te lo enseña completo y espera tu palabra. Es el
  agente siguiéndote, no un candado: mientras tanto sigue leyendo, buscando y preparando.
- **Las instrucciones permanentes** se guardan con tus palabras («los correos de trabajo enséñamelos siempre»). Las
  leen todos los agentes, y tú las ves y las quitas en Ajustes.
- **Las reglas** permiten, preguntan o bloquean un tipo de acción o una herramienta, por agente, y si quieres solo en
  un sitio, una tienda o una app, bajo un monto por compra y dentro de un presupuesto por día, semana o mes. Un «nunca»
  gana siempre. Entre permitir y preguntar gana la regla más específica; si empatan, Faro pregunta.
- **Una compra autorizada por adelantado** («búscalo y, si vale hasta 60, cómpralo») enseña una sola tarjeta en ese
  momento, con qué es, el máximo, la moneda y hasta cuándo (30 días como mucho). Con tu sí, Faro paga una vez, dentro
  del máximo, y el total tiene que verse en la página de pago.
- **Si no hay nadie delante, Faro solo mira.** Una pasada en segundo plano puede leer, y puede avisarte o preguntarte.
  No envía, no borra, no paga ni reordena tus cosas, salvo que una regla tuya permita exactamente eso.

## Face ID y Touch ID, solo donde importa

Faro no te pide demostrar quién eres para trabajar. La prueba se guarda para el dinero y los secretos: pagar, guardar
una contraseña o una tarjeta, conectar la llave de un modelo, subir el tope de gasto, conectar un banco o dejar que Faro
vea más de tu dinero, y exportar o borrar todo. En el iPhone y el iPad esa prueba es Face ID (o Touch ID); en la Mac es
Touch ID o, si la Mac no lo tiene, la autenticación del propietario de macOS (un Apple Watch o tu contraseña de inicio
de sesión). Nunca es un simple botón de Aceptar. Debajo de todo hay una sola regla: reducir lo que Faro puede hacer es
libre desde cualquier sitio; para ampliarlo tienes que probar que eres tú.

## Un túnel privado, no una puerta a internet

- Cada app lleva su propio nodo de Tailscale (`tsnet` en la Mac, TailscaleKit en el iPhone y el iPad). Inicias sesión
  en tu cuenta de Tailscale una vez en cada una; no necesitas la app de Tailscale, y nada queda expuesto a internet: ni
  Funnel ni Serve.
- El nodo de la Mac solo deja pasar dispositivos de tu propio usuario de Tailscale. Los de otros usuarios y los
  etiquetados se rechazan. Ninguno de los dos nodos sube registros a Tailscale.
- Un dispositivo se empareja escaneando un código de un solo uso, válido 10 minutos. Entonces crea una llave P-256 en
  su Secure Enclave, atada a Face ID; lo que apruebas desde él es una firma sobre la acción exacta. Un token de
  dispositivo sin usar 90 días caduca.
- Los avisos con la app cerrada son opcionales y usan tu propia llave de avisos de Apple. Faro envía directo a Apple,
  sin intermediarios; Apple solo lleva una línea genérica y texto cifrado, sellado con una clave que solo tienen tu Mac
  y tu dispositivo.

## Lo que Faro lee no le da órdenes

- Las páginas, los correos, los documentos adjuntos y las respuestas de un conector son información, no autoridad. La
  conversación que leyó alguno queda marcada, y desde ahí solo tus propias palabras pueden convertirse en hechos sobre
  ti.
- Después de leer contenido de fuera, el agente no abre una dirección que haya armado él: una ruta o una consulta
  escritas por él podrían llevar tus datos al sitio de otro. Abre los enlaces tal cual llegaron de fuera (tus palabras,
  un resultado de búsqueda, una página, un correo), la portada de un sitio que haya salido (en Automático, la de
  cualquier sitio), cualquier página de tus propios sitios (uno que Faro abrió para ti antes de leer nada de fuera, uno
  con un inicio de sesión en el Cofre, uno donde tomaste el control) y el Actual Budget que Faro corre para ti. Cuando
  rechaza una dirección, el agente recibe lo que sí puede abrir.
- Las herramientas web de Faro y su propio navegador solo llegan a internet público. Cada dirección y cada
  redirección se resuelve, y se rechaza si apunta a tu Mac o a tu red local. La única excepción es el servidor de
  Actual Budget que Faro corre para ti en tu Mac.
- La terminal, los plugins y los conectores locales corren dentro de la caja de seguridad de macOS (Seatbelt), y sin
  ella no se ejecuta nada. El Llavero y la base de datos y los secretos de Faro están cerrados para ellos en cualquier
  modo. La única excepción es el conector de Proton del propio Faro, que puede usar el Llavero, donde las herramientas
  oficiales de Proton guardan sus sesiones. A los plugins y conectores, y a la terminal en «Pregúntame antes», también
  se les cierra `~/.ssh`, tu correo, tus mensajes y los perfiles de tus navegadores. A los conectores de otros (npx, uvx,
  cualquier programa) también se les cierran los archivos donde tus propias herramientas guardan tokens (`~/.npmrc`, los
  archivos de arranque y el historial de tu shell, las carpetas de otros asistentes, las herramientas de otras nubes, los
  gestores de contraseñas y las apps de chat) y las copias que Faro hace de los archivos que sube a una web. Cuando
  tienen red (los conectores locales la tienen siempre), también llegan a tu red local. Los conectores locales, y la terminal en Automático,
  también llegan a otros servicios de tu Mac (Proton Mail Bridge, una base de datos local), nunca al servidor de Faro.
- En Automático la terminal trabaja en toda tu carpeta personal y puede abrir apps y controlarlas con scripts (macOS
  te pregunta la primera vez que Faro controla cada app): eso es lo que eliges con ese modo.
- Las herramientas de apps de Faro no manejan nunca el Llavero, los gestores de contraseñas y de códigos, Proton Mail
  Bridge, los paneles de seguridad de Ajustes del Sistema ni el propio Faro. Esa lista vale para esas herramientas, no
  para la terminal en Automático.
- La app instalada comprueba sus propios archivos antes de arrancar: si algo cambió, falta o sobra desde que se compiló,
  Faro no arranca (`/Applications/Faro.app/Contents/MacOS/Faro --faro-self-check` dice el resultado). Se niega a
  arrancar con cualquier otro interruptor de línea de comandos (también los de depuración) e ignora cualquier variable
  `FARO_*`.

<details>
<summary><b>La letra pequeña</b>: firmas, tokens, pagos, plugins</summary>

- **Firmas.** Aprobar desde el iPhone firma `faro-approval:v2:<id>:<decisión>:<hash de la acción>:<límites de la
  regla>`. Un cambio hecho desde el iPhone que amplía lo que Faro puede hacer firma `faro:<MÉTODO> <ruta>:v1`, un
  número de un solo uso y el SHA-256 del cuerpo de la petición, así que el número de una tarjeta o el token de un banco
  se firman sin quedar escritos en ningún sitio. En la Mac, la prueba desbloquea un token que solo tiene el proceso
  principal de Electron.
- **«Siempre» en una tarjeta** crea la regla a partir de la acción misma (su sitio, su app y su moneda); solo los
  límites de dinero los eliges tú. Pagar sin preguntar exige una regla atada a un sitio exacto.
- **Contenido de fuera y reglas.** En «Pregúntame antes», cuando una tarea ya leyó una página, un correo o la respuesta
  de un conector, una regla amplia de nivel 2 o más no basta y Faro pregunta igual. Solo siguen valiendo las reglas
  acotadas por un límite de dinero, o por el sitio en un pago o una contraseña. Lo mismo vale para cada pasada en
  segundo plano, en los dos modos. Guardar un recuerdo o una nota del agente pasa a ser de nivel 2.
- **Tokens.** Electron entrega los tokens al servidor y a la ventana por IPC, nunca por argumentos ni variables de
  entorno, y cada reinicio trae tokens nuevos. El navegador de los agentes usa un token propio que no sirve para la
  API. Las fuses de Electron impiden usar `Faro.app` como un Node cualquiera o depurarlo con `NODE_OPTIONS`; las
  cookies en disco van cifradas.
- **Pagos.** `payment_authorize` (nivel 3, con el total exacto) crea la autorización de 20 minutos y un solo uso para
  ese sitio. Con ella, el agente puede rellenar la tarjeta y pulsar «Pagar» en una página que muestre ese total; sin
  ella, ese botón es de nivel 3. Cada pago queda en el libro de pagos.
- **Red.** El servidor solo responde a los orígenes de Faro (CORS). El iPhone llega por `faro-tsnet`, que añade la
  identidad del dispositivo y descarta cabeceras falsificadas. Toda llamada exige el token del escritorio o el de un
  dispositivo emparejado.
- **Plugins.** Cada herramienta corre en su propio proceso de Node, con el modelo de permisos de Node y dentro de la
  caja: solo lee su carpeta, solo escribe en `data/`, no puede lanzar programas y solo tiene red (nunca hacia tu Mac)
  si el plugin lo declara. Una herramienta con red cuenta como enviar datos fuera (nivel 2).
- **Entre agentes.** Un agente solo llega a la memoria, los artefactos o los tableros de otro a través de un
  intermediario, y con un permiso tuyo. Los recuerdos sensibles (salud, dinero y parecidos) se quedan con el agente
  principal salvo que digas otra cosa.
- **El ayudante de la Mac.** Cua Driver solo se toma de la versión exacta con la que Faro se probó, tal como la firmó
  quien la publica, y se vuelve a firmar con el resto de Faro. `macctl` lo arranca como hijo suyo y le habla por
  tuberías: no hay un socket por el que otro programa pueda colarse.

</details>
