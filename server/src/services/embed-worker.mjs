/*
 * Search by meaning on this Mac (services/local-embeddings.ts starts it when a text has to be embedded): bge-m3 on
 * llama.cpp, through node-llama-cpp's prebuilt binaries (Metal on Apple silicon). With the model loaded this process
 * takes several hundred MB, which is why the server never loads it itself. It reads the model it is given and nothing
 * else; nothing here uses the network, downloads or builds anything.
 *
 *   node embed-worker.mjs --model <bge-m3-Q8_0.gguf> [--context 1024] [--idle-ms 300000]
 *
 * One JSON object per line, both ways:
 *   it says   {"ready":{"dimensions":1024,"context":1024,"pooling":2}}       once the model is loaded
 *   asked     {"id":7,"texts":["…","…"]}
 *   it says   {"id":7,"vectors":["<base64 of float32 little-endian>", null, …]}   null: a text with nothing to embed
 *             {"id":7,"error":"…"}                                             that request failed; the next one is heard
 *             {"fatal":"…"}                                                    it could not start; it ends
 *
 * Each text is embedded as llama.cpp's own tokenizer would with its special tokens (bge-m3: <s> … </s>), cut to what the
 * context holds, pooled the way the model says (bge-m3: its CLS token, the dense vector) and L2-normalised. It ends when
 * its input closes (the server let it go, or the server is gone) or after `--idle-ms` without a request.
 */
import { createInterface } from 'node:readline'

const args = {}
for (let i = 2; i + 1 < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1]
const CONTEXT = Math.max(64, Math.min(8192, Number(args.context) || 1024))
const IDLE_MS = Math.max(1000, Number(args['idle-ms']) || 300_000)

/** One line out; `then` once it is written (an exit right after a write could lose it). */
function say(message, then) {
  process.stdout.write(`${JSON.stringify(message)}\n`, then)
}

function fatal(e) {
  say({ fatal: String(e?.message ?? e).slice(0, 300) }, () => process.exit(1))
}

process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)

if (!args.model) fatal(new Error('no --model'))

let idle
const rest = () => {
  clearTimeout(idle)
  idle = setTimeout(() => process.exit(0), IDLE_MS)
}

const { getLlama, LlamaLogLevel } = await import('node-llama-cpp')
const llama = await getLlama({
  // Only the prebuilt binaries inside Faro: never a download, never a build from source.
  build: 'never',
  usePrebuiltBinaries: true,
  skipDownload: true,
  progressLogs: false,
  gpu: 'auto',
  logLevel: LlamaLogLevel.error,
  // llama.cpp's own messages go to stderr, which the server reads only to say why a start failed.
  logger: (level, message) => process.stderr.write(`[${level}] ${String(message).slice(0, 500)}\n`),
})
const model = await llama.loadModel({ modelPath: args.model })
// Non-causal attention: a text is evaluated in one batch, so the batch is as large as the context.
const context = await model.createEmbeddingContext({ contextSize: CONTEXT, batchSize: CONTEXT })
const { bos, eos } = model.tokens
const head = model.tokens.shouldPrependBosToken && bos != null ? [bos] : []
const tail = model.tokens.shouldAppendEosToken && eos != null ? [eos] : []
/** Room for the text's own tokens: the special ones around it, and one place the context keeps. */
const room = CONTEXT - 1 - head.length - tail.length
const pooling = model.fileInfo?.metadata?.[model.fileInfo?.metadata?.general?.architecture]?.pooling_type ?? null

/** The vector of one text, unit length; null for a text with nothing to embed. */
async function vector(text) {
  const tokens = typeof text === 'string' ? model.tokenize(text) : []
  if (!tokens.length) return null
  const { vector: raw } = await context.getEmbeddingFor([...head, ...tokens.slice(0, room), ...tail])
  let norm = 0
  for (const x of raw) norm += x * x
  norm = Math.sqrt(norm)
  if (!(norm > 0) || !Number.isFinite(norm)) return null
  const out = Float32Array.from(raw, (x) => x / norm)
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64')
}

say({ ready: { dimensions: model.embeddingVectorSize, context: CONTEXT, pooling } })
rest()

// One request at a time, in the order they came: the model holds one sequence.
let turn = Promise.resolve()
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', (line) => {
  rest()
  turn = turn.then(async () => {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      return
    }
    if (!request || typeof request !== 'object') return
    const { id, texts } = request
    try {
      if (!Array.isArray(texts)) throw new Error('no texts')
      const vectors = []
      for (const text of texts) vectors.push(await vector(text))
      say({ id, vectors })
    } catch (e) {
      say({ id, error: String(e?.message ?? e).slice(0, 300) })
    }
    rest()
  })
})
// The server let it go (or is gone): what was asked is finished, the model is released, and it ends once its last
// line is out.
lines.on('close', () => {
  void turn.then(async () => {
    clearTimeout(idle)
    await context.dispose().catch(() => undefined)
    await model.dispose().catch(() => undefined)
    await llama.dispose().catch(() => undefined)
    process.stdout.write('', () => process.exit(0))
  })
})
