'use strict'
/*
 * One dictation on this Mac, then it ends (services/local-stt.ts starts it for every take). SenseVoice Small on
 * sherpa-onnx: with the model loaded this process takes about 1.1 GB, which is why the server never loads it itself.
 * It reads the files it is given and nothing else; nothing here uses the network.
 *
 *   node sensevoice-worker.cjs --model <model.int8.onnx> --tokens <tokens.txt> --vad <silero_vad.onnx> --wav <audio.wav>
 *   node sensevoice-worker.cjs --kind parakeet --encoder <…> --decoder <…> --joiner <…> --tokens <…> --vad <…> --wav <…>
 *
 * The second is Parakeet (a NeMo transducer: Spanish, English and other European languages, about 1.8 GB loaded):
 * the same take, pieces and answer, with the language left empty (the model writes it without saying which it is).
 *
 * Prints {"text": "…", "lang": "en"} on stdout. The model is made for short takes: audio longer than LONG_SECONDS is
 * cut where she pauses (silero VAD) into pieces of about that length, and each piece is transcribed by itself.
 */
const sherpa = require('sherpa-onnx-node')

const RATE = 16000
const LONG_SECONDS = 20
/** The size silero listens in at 16 kHz. */
const WINDOW = 512
/** The silence kept around a piece: the detector cuts so close that the first sound of a word can fall outside. */
const AROUND = 0.2 * RATE

const paths = {}
for (let i = 2; i + 1 < process.argv.length; i += 2) paths[process.argv[i].replace(/^--/, '')] = process.argv[i + 1]

const parakeet = paths.kind === 'parakeet'
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: RATE, featureDim: 80 },
  modelConfig: parakeet
    ? { transducer: { encoder: paths.encoder, decoder: paths.decoder, joiner: paths.joiner }, tokens: paths.tokens, modelType: 'nemo_transducer', numThreads: 4, provider: 'cpu', debug: 0 }
    : { senseVoice: { model: paths.model, language: 'auto', useInverseTextNormalization: 1 }, tokens: paths.tokens, numThreads: 2, provider: 'cpu', debug: 0 },
})

/** Parakeet hears a take of a second or less better with silence around it («Sí.» came back as «See.» without). */
const SHORT = 2 * RATE
function roomy(samples) {
  if (!parakeet || samples.length >= SHORT) return samples
  const out = new Float32Array(samples.length + 0.9 * RATE)
  out.set(samples, 0.4 * RATE)
  return out
}

function transcribe(heard) {
  const samples = roomy(heard)
  const stream = recognizer.createStream()
  stream.acceptWaveform({ sampleRate: RATE, samples })
  recognizer.decode(stream)
  const result = recognizer.getResult(stream)
  // «<|en|>» → «en».
  return { text: String(result.text ?? '').trim(), lang: String(result.lang ?? '').replace(/[^a-z]/gi, '') }
}

/** A long take in pieces of about LONG_SECONDS at most, cut where she pauses; what is not speech is left out. */
function pieces(samples) {
  const vad = new sherpa.Vad({ sileroVad: { model: paths.vad, threshold: 0.5, minSilenceDuration: 0.3, minSpeechDuration: 0.25, maxSpeechDuration: LONG_SECONDS, windowSize: WINDOW }, sampleRate: RATE, numThreads: 1, provider: 'cpu', debug: 0 }, 2 * LONG_SECONDS)
  /** Each piece as [from, to) in samples: stretches of speech one after another, while they fit. */
  const cuts = []
  const note = () => {
    while (!vad.isEmpty()) {
      const speech = vad.front()
      vad.pop()
      const to = speech.start + speech.samples.length
      const last = cuts.at(-1)
      if (last && to - last.from <= LONG_SECONDS * RATE) last.to = to
      else cuts.push({ from: speech.start, to })
    }
  }
  for (let at = 0; at + WINDOW <= samples.length; at += WINDOW) {
    vad.acceptWaveform(samples.subarray(at, at + WINDOW))
    note()
  }
  vad.flush()
  note()
  // A little of the silence around each piece, and never more than half the pause it shares with the next one.
  return cuts.map((cut, i) => {
    const before = i ? (cuts[i - 1].to + cut.from) >> 1 : 0
    const after = i + 1 < cuts.length ? (cut.to + cuts[i + 1].from) >> 1 : samples.length
    return samples.subarray(Math.max(cut.from - AROUND, before), Math.min(cut.to + AROUND, after))
  })
}

const wave = sherpa.readWave(paths.wav)
// The apps record at 16 kHz already; any other WAV is brought to it, for the detector and the model alike.
const samples = wave.sampleRate === RATE ? wave.samples : new sherpa.LinearResampler(wave.sampleRate, RATE).flush(wave.samples)
const parts = (samples.length > LONG_SECONDS * RATE ? pieces(samples) : [samples]).map(transcribe).filter((part) => part.text)
const lang = parts[0]?.lang ?? ''
// Chinese, Japanese and Cantonese are written without spaces between sentences.
process.stdout.write(JSON.stringify({ text: parts.map((part) => part.text).join(/^(zh|ja|yue)$/.test(lang) ? '' : ' '), lang }))
