import { MAX_TAKE_SECONDS } from '../components/take.ts'

const OUTPUT_RATE = 16_000
const FILTER_PHASES = 64

/** Windowed low-pass filters centered at fractional source samples. The cutoff is 90% of the output Nyquist. */
function filters(inputRate: number, half: number): Float64Array[] {
  const cutoff = 0.45 * OUTPUT_RATE / inputRate
  return Array.from({ length: FILTER_PHASES }, (_, phase) => {
    const taps = new Float64Array(half * 2 + 1)
    let sum = 0
    for (let k = -half; k <= half; k++) {
      const t = k - phase / FILTER_PHASES
      const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t)
      const window = 0.54 + 0.46 * Math.cos(Math.PI * k / half)
      taps[k + half] = sinc * window
      sum += taps[k + half]!
    }
    for (let k = 0; k < taps.length; k++) taps[k] = taps[k]! / sum
    return taps
  })
}

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))

/** Incremental mono PCM. Only a short filter tail and encoded chunks survive each microphone callback. */
export class VoiceWav {
  private readonly half: number
  private readonly taps: Float64Array[]
  private tail = new Float32Array(0)
  inputSamples = 0
  private written = 0
  // The 44-byte header plus the first two samples is exactly 48 bytes. All non-final base64 pieces
  // have a multiple of three bytes and concatenate without embedded padding.
  private readonly header = new Uint8Array(48)
  private readonly headerView = new DataView(this.header.buffer)
  private readonly block = new Uint8Array(6_144)
  private readonly pcm = new DataView(this.block.buffer)
  private used = 0
  private readonly pieces: string[] = ['']

  private readonly inputRate: number

  constructor(inputRate: number) {
    this.inputRate = inputRate
    this.half = inputRate > OUTPUT_RATE ? Math.max(4, Math.min(24, Math.ceil(4 * inputRate / OUTPUT_RATE))) : 0
    this.taps = this.half ? filters(inputRate, this.half) : []
  }

  append(data: Float32Array): void {
    const remaining = Math.floor(MAX_TAKE_SECONDS * this.inputRate) - this.inputSamples
    if (remaining <= 0 || !data.length) return
    const chunk = data.length <= remaining ? data : data.subarray(0, remaining)
    if (this.inputRate === OUTPUT_RATE) {
      this.inputSamples += chunk.length
      for (const value of chunk) this.write(value)
      return
    }
    this.convert(chunk, false)
  }

  private convert(data: Float32Array, final: boolean): void {
    const first = this.inputSamples - this.tail.length
    let samples = data
    if (this.tail.length) {
      samples = new Float32Array(this.tail.length + data.length)
      samples.set(this.tail)
      samples.set(data, this.tail.length)
    }
    this.inputSamples += data.length
    const count = Math.floor(this.inputSamples * OUTPUT_RATE / this.inputRate)
    while (this.written < count) {
      const position = this.written * this.inputRate / OUTPUT_RATE
      const center = Math.floor(position)
      const fraction = position - center
      if (!final && center + (this.half || 1) >= this.inputSamples) break
      const local = center - first
      if (this.half) {
        const filter = this.taps[Math.floor(fraction * FILTER_PHASES)]!
        const left = local - this.half
        let value = 0
        for (let t = Math.max(0, -left), end = Math.min(filter.length, samples.length - left); t < end; t++) {
          value += samples[left + t]! * filter[t]!
        }
        this.write(value)
      } else {
        const a = samples[local]!
        this.write(a + fraction * ((samples[local + 1] ?? a) - a))
      }
    }
    // Keep only source samples needed by the next output sample, even for irregular callback sizes.
    const keepFrom = Math.floor(this.written * this.inputRate / OUTPUT_RATE) - this.half
    this.tail = final ? new Float32Array(0) : samples.slice(Math.max(0, keepFrom - first))
  }

  private write(value: number): void {
    const clamped = Math.max(-1, Math.min(1, value))
    const pcm = clamped < 0 ? clamped * 32768 : clamped * 32767
    if (this.written < 2) this.headerView.setInt16(44 + this.written * 2, pcm, true)
    else {
      this.pcm.setInt16(this.used, pcm, true)
      this.used += 2
      if (this.used === this.block.length) {
        this.pieces.push(base64(this.block))
        this.used = 0
      }
    }
    this.written++
  }

  finish(): { audio: string; seconds: number } | null {
    if (this.inputSamples < this.inputRate * 0.5) return null
    if (this.inputRate !== OUTPUT_RATE) this.convert(new Float32Array(0), true)
    const v = this.headerView
    const tag = (at: number, word: string) => {
      for (let i = 0; i < word.length; i++) v.setUint8(at + i, word.charCodeAt(i))
    }
    tag(0, 'RIFF')
    v.setUint32(4, 36 + this.written * 2, true)
    tag(8, 'WAVE')
    tag(12, 'fmt ')
    v.setUint32(16, 16, true)
    v.setUint16(20, 1, true)
    v.setUint16(22, 1, true)
    v.setUint32(24, OUTPUT_RATE, true)
    v.setUint32(28, OUTPUT_RATE * 2, true)
    v.setUint16(32, 2, true)
    v.setUint16(34, 16, true)
    tag(36, 'data')
    v.setUint32(40, this.written * 2, true)
    this.pieces[0] = base64(this.header)
    const last = this.used ? base64(this.block.subarray(0, this.used)) : ''
    return { audio: this.pieces.join('') + last, seconds: this.written / OUTPUT_RATE }
  }
}
