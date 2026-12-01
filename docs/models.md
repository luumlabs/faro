<p align="right"><b>English</b> · <a href="models.es.md">Español</a></p>

# Models

Faro thinks with the model you choose, and the one you pick is the whole team's. You choose it the first time you
open Faro (if Ollama or LM Studio is already running on the Mac, Faro offers that one), and you can change it any time
in *Settings › AI model*. The providers, and how each one connects, are in the README:
[Pick a model](../README.md#pick-a-model).

Faro only signs in through each provider's official program and never uses another app's client id. You can set how
hard the model thinks, and a monthly or daily spending cap: every call reserves its highest possible cost first, so
agents working in parallel cannot overshoot together.

## What is left

The chat's header shows what is left for the model you are talking to, as far as something real says it: the provider's
own answer where it has one (OpenRouter: what is left of the key's limit; DeepSeek: your balance), the balance a provider
sends with its answers (Venice), what is left of your own caps, or what Faro itself has spent. A plan such as ChatGPT's
shows its use today and over seven days, and where to see the rest. A per-minute request window is never shown as a
balance, and nothing is estimated. What is asked of OpenRouter and DeepSeek, and when, is in [privacy](privacy.md).

## Prompt caching

The prompt is laid out for the cache. First what is stable: constitution, persona, team, a snapshot of memory frozen
per conversation, and the tools in a fixed order. Then the history, which only grows. Each turn's context (the time,
recalled memories) goes at the end of the newest message and is stored with it, so it repeats identically on later
turns.

- **DeepSeek**: automatic disk cache by prefix, isolated with `user_id`. In thinking mode with tools, each turn's
  `reasoning_content` is sent back (the API requires it).
- **Venice**: Venice's own system prompt is switched off, `prompt_cache_key` per agent, and a model's capabilities are
  checked before sending tools or reasoning.
- **Anthropic**: explicit `cache_control` breakpoints on the tools, the system prompt and the newest message; thinking
  blocks are replayed with their signatures in tool loops.
- **OpenRouter**: most models cache by themselves; for Claude and Qwen Faro marks `cache_control`, and `session_id`
  keeps each agent on the same upstream. `reasoning_details` are sent back.
- **OpenAI**: `prompt_cache_key` per agent. **xAI**: `x-grok-conv-id`, so each agent returns to the server that holds
  its cache. **Gemini**: implicit prefix cache. **Groq** and **OpenCode Zen**: a stable prefix. **Local**: the server
  reuses its KV cache while the prefix does not change.
