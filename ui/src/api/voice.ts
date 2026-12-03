import { api } from './store'
import { platform } from './platform'
import { speechChunks, takeIsFull } from '../components/take.ts'
import { VoiceWav } from './voice-pcm.ts'

/*
 * Push-to-talk. Audio is captured with Web Audio and encoded as 16 kHz mono WAV in the page, so the same
 * recording works with every speech-to-text engine (Groq, Venice, OpenAI, a local whisper server, or the
 * Mac's own dictation) on the Mac, in Electron and in the iPhone's WebView alike.
 */

let microphonePreviouslyGranted = false

export class Recorder {
  private ctx?: AudioContext
  private stream?: MediaStream
  private node?: ScriptProcessorNode
  private take?: VoiceWav
  /** Set when the take ends before the microphone finished opening, so it is closed instead of left on. */
  private ended = false
  awaitingPermission = !microphonePreviouslyGranted

  private full = false

  /**
   * `onFull`: the take reached its longest length (components/take.ts MAX_TAKE_SECONDS): finish it as if she had
   * stopped. Every place that records passes one: a take that grows past it can no longer be uploaded and is lost.
   */
  async start(onLevel: (level: number) => void, onFull: () => void, onInterrupted?: () => void) {
    // A previously granted permission may still need a moment to power up the microphone after a short tap.
    let before: PermissionState | undefined
    void navigator.permissions?.query?.({ name: 'microphone' as PermissionName }).then(permission => {
      before = permission.state
      if (!this.stream && !this.ended) this.awaitingPermission = before !== 'granted'
      if (before !== 'granted') microphonePreviouslyGranted = false
    }).catch(() => undefined)
    const previouslyGranted = microphonePreviouslyGranted
    if (platform === 'desktop') {
      const granted = await window.faroDesktop?.askMicrophone?.()
      if (granted === false) {
        microphonePreviouslyGranted = false
        throw new DOMException('', 'NotAllowedError')
      }
      if (granted) { microphonePreviouslyGranted = true; this.awaitingPermission = false }
      if (this.ended) return
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    this.awaitingPermission = false
    microphonePreviouslyGranted = true
    if (this.ended || before === 'prompt' || (!before && !previouslyGranted)) {
      stream.getTracks().forEach((t) => t.stop())
      return this.ended ? undefined : 'permission-granted'
    }
    this.stream = stream
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => { if (!this.ended) onInterrupted?.() }, { once: true })
    }
    this.ctx = new AudioContext()
    // iOS (and Chrome without a fresh gesture) can create the context suspended: nothing would be recorded.
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => undefined)
    if (this.ended) {
      this.teardown()
      return
    }
    const source = this.ctx.createMediaStreamSource(this.stream)
    const rate = this.ctx.sampleRate
    // ScriptProcessor accepts powers of two. A short callback also bounds the unreported tail at release.
    const blockSize = Math.max(256, Math.min(4096, 2 ** Math.round(Math.log2(rate * 0.04))))
    this.node = this.ctx.createScriptProcessor(blockSize, 1, 1)
    this.take = new VoiceWav(rate)
    this.node.onaudioprocess = (e) => {
      if (!this.take || this.ended || this.full) return
      const data = e.inputBuffer.getChannelData(0)
      this.take.append(data)
      if (takeIsFull(this.take.inputSamples, rate)) {
        this.full = true
        queueMicrotask(() => { if (!this.ended) onFull() })
      }
      let sum = 0
      for (let i = 0; i < data.length; i += 8) sum += data[i]! * data[i]!
      onLevel(data.length ? Math.sqrt(sum / Math.ceil(data.length / 8)) : 0)
    }
    source.connect(this.node)
    this.node.connect(this.ctx.destination)
  }

  private teardown() {
    this.ended = true
    if (this.node) this.node.onaudioprocess = null
    this.node?.disconnect()
    this.stream?.getTracks().forEach((t) => t.stop())
    if (this.ctx && this.ctx.state !== 'closed') void this.ctx.close().catch(() => undefined)
    this.node = undefined
    this.stream = undefined
    this.ctx = undefined
  }

  cancel() {
    this.teardown()
    this.take = undefined
  }

  /** Stops and returns base64 WAV, or null when the take was too short to be speech. */
  stop(): { audio: string; seconds: number } | null {
    const take = this.take
    this.take = undefined
    this.teardown()
    return take?.finish() ?? null
  }
}

/** `conversationId`: an incognito chat or an agent on a local model keeps the voice on the Mac (the server decides). */
export async function transcribe(audio: string, conversationId?: string): Promise<string> {
  const r = await api().post<{ text: string }>('/api/voice/transcribe', { audio, mime: 'audio/wav', ...(conversationId ? { conversationId } : {}) })
  return r.text
}

// ── Spoken replies ──

let current: { audio: HTMLAudioElement; url: string; key: string; done: () => void } | null = null
/** Bumped by every `speak` and every `stopSpeaking`: an audio still on its way when it moves is never played. */
let turn = 0
const listeners = new Set<(key: string | null) => void>()

export function onSpeaking(cb: (key: string | null) => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

function emit(key: string | null) {
  for (const l of listeners) l(key)
}

export function stopSpeaking() {
  // Also what has been asked for and has not arrived yet: it must not start after «stop».
  turn++
  if (!current) return
  const { audio, url, done } = current
  current = null
  audio.pause()
  URL.revokeObjectURL(url)
  done()
  emit(null)
}

/**
 * Plays `text` with the configured voice, piece by piece (speechChunks): the first sentence is heard while the rest
 * is being made. `key` identifies what is playing (a message id). One voice at a time: the latest request wins, and
 * a voice asked for earlier that arrives later is dropped unheard (two answers never play over each other, and there
 * is never a voice that «stop» cannot reach). Resolves when the whole answer was read, or it was stopped.
 */
export async function speak(text: string, key: string, conversationId?: string) {
  stopSpeaking()
  const mine = ++turn
  const pieces = speechChunks(text)
  const make = (i: number) => api().blob('POST', '/api/voice/speak', { text: pieces[i], ...(conversationId ? { conversationId } : {}) })
  let coming: Promise<Blob> | undefined = pieces.length ? make(0) : undefined
  try {
    for (let i = 0; i < pieces.length; i++) {
      const blob = await coming!
      // Something else was asked for (or she stopped it) while this one was being made.
      if (mine !== turn) return
      // The next piece is made while this one plays.
      coming = i + 1 < pieces.length ? make(i + 1) : undefined
      coming?.catch(() => undefined)
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      let broken = false
      const ended = new Promise<void>((done) => {
        current = { audio, url, key, done }
        audio.onended = () => done()
        // A piece that cannot be decoded ends the reading as a failure, never as «Parar» left with nothing playing.
        audio.onerror = () => ((broken = true), done())
        // Paused by the system (the app went to the background on iOS), not by Faro: the reading stops there.
        audio.onpause = () => {
          if (current?.audio === audio && !audio.ended) stopSpeaking()
        }
      })
      if (i === 0) emit(key)
      try {
        await audio.play()
      } catch (e) {
        // Stopped or replaced before it could start (that already released it): not a failure.
        if (current?.audio !== audio) return
        throw e
      }
      await ended
      if (mine !== turn) return
      if (broken) throw new Error('audio')
      URL.revokeObjectURL(url)
    }
  } catch (e) {
    // It could not go on: what it held is released and nothing claims to be playing.
    if (mine === turn) stopSpeaking()
    throw e
  }
  // Read to the end.
  if (mine === turn) {
    current = null
    turn++
    emit(null)
  }
}
