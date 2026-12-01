<p align="right"><a href="how-it-works.md">English</a> · <b>Español</b></p>

# Cómo funciona

```mermaid
flowchart LR
  subgraph phone["iPhone o iPad"]
    ios["Faro para iPhone y iPad<br/>la misma interfaz, envoltura de Capacitor"]
    enclave["Llave en el Secure Enclave<br/>firmas con Face ID"]
  end

  subgraph tunnel["Túnel privado, tu tailnet"]
    tsnet["faro-tsnet<br/>nodo de Tailscale integrado"]
  end

  subgraph mac["Tu Mac"]
    subgraph app["Faro.app, Electron"]
      ui["Ventana, barra de menús, panel rápido<br/>Bitácora, Faro, Finanzas"]
      browser["Navegador de los agentes<br/>Chromium propio, cookies propias"]
      vault["Cofre<br/>cifrado, clave en el Llavero"]
    end
    server["Servidor de Faro, Node<br/>solo 127.0.0.1"]
    gate["Puerta de permisos<br/>niveles, reglas, aprobaciones"]
    db[("SQLite<br/>memoria, chats, rutinas")]
    macctl["macctl y Cua Driver<br/>tus apps, por accesibilidad"]
    box["Caja de seguridad<br/>terminal, plugins, MCP local"]
  end

  subgraph outside["Fuera"]
    models["Proveedor del modelo<br/>o un modelo en tu Mac"]
    web["Sitios web y servicios conectados"]
  end

  ios <--> tsnet
  enclave -.-> ios
  tsnet <--> server
  ui <--> server
  server <--> db
  server --> gate
  gate --> browser
  gate --> macctl
  gate --> box
  gate --> vault
  vault -- "rellena el campo" --> browser
  vault -- "rellena el campo" --> macctl
  server <--> models
  browser --> web
```

El modelo propone, la puerta decide y el Cofre rellena lo que el modelo no debe ver.

<details>
<summary><b>El mapa detallado</b></summary>

```
iPhone, iPad (Capacitor + la misma interfaz) ── TailscaleKit ───────────┐
  llave en el Secure Enclave, Face ID                                   ▼
Mac: Faro.app (Electron)                          faro-tsnet (tsnet: nodo propio, «faro-mac», en tu tailnet)
 ├─ ventana (React; papel y tinta), barra de menús, panel de ⌥Espacio   │  proxy que añade la identidad del dispositivo en el tailnet
 ├─ Touch ID o autenticación del propietario (faro-auth)                ▼
 ├─ secretos: un archivo cifrado, con su clave en el Llavero
 ├─ navegador de los agentes (Chromium, cookies propias, solo internet público)
 └─ servidor de Faro (Node, 127.0.0.1) ◄────────────────────────────────┘
     ├─ agentes: bucle con herramientas; un agente principal y especialistas; delegación a través de un intermediario
     ├─ proveedores: DeepSeek · Venice · Groq · Anthropic · OpenAI · ChatGPT · Google Gemini · xAI Grok · OpenRouter · OpenCode Zen · local
     ├─ voz: dictado (Groq Whisper, Venice, OpenAI, un servidor local, el reconocimiento de macOS, Parakeet en la Mac) y voz (Venice, OpenAI, Groq en inglés, un servidor local, las voces de la Mac)
     ├─ imágenes: Venice, OpenAI o un servidor local
     ├─ memoria: perfil + recuerdos (FTS5 + embeddings) + reflexión en segundo plano + habilidades
     ├─ puerta de permisos: niveles de riesgo, reglas, aprobaciones con Face ID / Touch ID
     ├─ rutinas, revisiones planeadas e iniciativa (nada / te propongo / actúo), horas de silencio
     ├─ cofre: contraseñas y tarjetas que los agentes nunca ven
     ├─ macctl (Swift) + Cua Driver: usar las apps de la Mac por accesibilidad
     ├─ apps de Apple (JXA): Mail, Contactos, Notas, Atajos, Recordatorios, Mensajes (leer, y enviar iMessages)
     ├─ calendario: el propio de Faro, que importa del de Apple
     ├─ Proton Mail, a través de Proton Mail Bridge
     ├─ MCP: cualquier servidor (stdio, HTTP o SSE) y una galería de conectores
     ├─ plugins: habilidades y herramientas en JavaScript dentro de una caja (los agentes pueden crearlos)
     ├─ caja de seguridad (Seatbelt): la terminal, los plugins y los servidores MCP locales
     └─ dinero: datos del banco, solo lectura, y Actual Budget
```

</details>
