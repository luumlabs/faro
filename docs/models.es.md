<p align="right"><a href="models.md">English</a> · <b>Español</b></p>

# Modelos

Faro piensa con el modelo que tú elijas, y el que eliges es el de todo el equipo. Lo eliges la primera vez que abres
Faro (si Ollama o LM Studio ya están en marcha en la Mac, Faro te ofrece ese), y lo cambias cuando quieras en
*Ajustes › Modelo de IA*. Los proveedores, y cómo se conecta cada uno, están en el README:
[Elegir un modelo](../README.es.md#elegir-un-modelo).

Faro solo inicia sesión por el programa oficial de cada proveedor y nunca usa el identificador de cliente de otra app.
Puedes elegir cuánto piensa el modelo y poner un tope de gasto al mes o al día: cada llamada reserva antes su coste más
alto posible, para que varios agentes a la vez no se pasen juntos.

## Lo que queda

La cabecera del chat muestra lo que queda del modelo con el que hablas, hasta donde algo real lo dice: la respuesta del
propio proveedor donde la hay (OpenRouter: lo que queda del límite de la clave; DeepSeek: tu saldo), el saldo que un
proveedor manda con sus respuestas (Venice), lo que te queda de tus topes, o lo que Faro mismo ha gastado. Un plan como
el de ChatGPT muestra su uso de hoy y de siete días, y dónde ver el resto. Una ventana de peticiones por minuto nunca se
enseña como si fuera un saldo, y nada se estima. Qué se le pregunta a OpenRouter y a DeepSeek, y cuándo, está en
[privacidad](privacy.es.md).

## La caché del prompt

El prompt se arma para la caché. Primero va lo estable: constitución, personalidad, equipo, una copia de la memoria
congelada por conversación y las herramientas en orden fijo. Después el historial, que solo crece. El contexto de cada
turno (la hora, los recuerdos recuperados) va al final del mensaje nuevo y se guarda con él, para que se repita
idéntico en los turnos siguientes.

- **DeepSeek**: caché de disco automática por prefijo, aislada con `user_id`. En modo *thinking* con herramientas se
  devuelve el `reasoning_content` de cada turno (la API lo exige).
- **Venice**: sin el system prompt de Venice, con `prompt_cache_key` por agente y las capacidades del modelo
  consultadas antes de enviar herramientas o razonamiento.
- **Anthropic**: marcas `cache_control` explícitas en las herramientas, el system prompt y el mensaje más nuevo; los
  bloques de *thinking* se reenvían con su firma en los bucles de herramientas.
- **OpenRouter**: la mayoría de los modelos cachean solos; para Claude y Qwen Faro marca `cache_control`, y
  `session_id` mantiene a cada agente en el mismo proveedor de destino. Los `reasoning_details` se reenvían.
- **OpenAI**: `prompt_cache_key` por agente. **xAI**: `x-grok-conv-id`, para que cada agente vuelva al servidor que
  guarda su caché. **Gemini**: caché implícita por prefijo. **Groq** y **OpenCode Zen**: un prefijo estable.
  **Local**: el servidor reutiliza su caché KV mientras el prefijo no cambie.
