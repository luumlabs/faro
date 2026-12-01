/*
 * The proof a paired iPhone gives before it WIDENS what Faro may do (narrowing is free from anywhere). The phone's
 * token alone is not enough: the request carries a one-use nonce (POST /api/rules/nonce) and a Face ID signature,
 * made by the phone's Secure Enclave key, over a message that binds the action and the exact request:
 *
 *   faro:<METHOD> <path>:v1\n<nonce>\n<sha256 of the canonical JSON body>
 *
 * The action is the request itself (its method and its path, so the agent, the item or the conversation named in
 * the path is signed too), and the body is hashed, never written: a card number or a bank token is signed without
 * appearing anywhere. A signature for one request is useless for another route, another body or another nonce.
 *
 * Shared by the server (server/src/api/proof.ts verifies it) and the apps (ui/src/api/client.ts signs it), so the
 * two cannot drift; pinned on both sides (server/test/prueba-desde-el-iphone.test.ts, ui/test/prueba-firmada.test.ts).
 * No imports: it runs the same in Node and in the phone's web view.
 */

/** Where the proof travels when the request has no body (GET, DELETE). */
export const PROOF_NONCE_HEADER = 'x-faro-proof-nonce'
export const PROOF_SIGNATURE_HEADER = 'x-faro-proof-signature'
/** Where it travels in a JSON body: `{ …, proof: { nonce, signature } }`. Not part of what is signed. */
export const PROOF_FIELD = 'proof'

export interface Proof {
  nonce: string
  signature: string
}

/**
 * Canonical JSON: the value as JSON would send it (no `undefined`, no functions), with the keys of every object in
 * code-unit order. Two bodies that mean the same request are the same bytes, whatever order they were written in.
 */
export function canonicalJson(value: unknown): string {
  const write = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    if (Array.isArray(v)) return `[${v.map(write).join(',')}]`
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${write(o[k])}`).join(',')}}`
  }
  return write(JSON.parse(JSON.stringify(value ?? {})))
}

/** The body that is signed: everything the request says, without the proof itself. A request without a body signs `{}`. */
export function proofBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {}
  const { [PROOF_FIELD]: _proof, ...rest } = body as Record<string, unknown>
  return rest
}

/** The action a proof is for: the method and the path of the request, as the server reads them (no query). */
export function proofAction(method: string, path: string): string {
  return `${method.toUpperCase()} ${new URL(path, 'http://faro.local').pathname}`
}

/** The exact bytes the phone signs and the server verifies. `hash` is SHA-256 in hex (the server passes Node's). */
export function proofMessage(method: string, path: string, nonce: string, body: unknown, hash: (text: string) => string = sha256Hex): string {
  return `faro:${proofAction(method, path)}:v1\n${nonce}\n${hash(canonicalJson(proofBody(body)))}`
}

const hasBody = (method: string) => ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())

/** How a signed request is sent: the proof inside the JSON body, or in two headers when the method has none. */
export function proofRequest(method: string, body: unknown, proof: Proof): { body?: Record<string, unknown>; headers: Record<string, string> } {
  if (hasBody(method)) return { body: { ...proofBody(body), [PROOF_FIELD]: { nonce: proof.nonce, signature: proof.signature } }, headers: {} }
  return { headers: { [PROOF_NONCE_HEADER]: proof.nonce, [PROOF_SIGNATURE_HEADER]: proof.signature } }
}

/** The same request without a proof (the Mac, or a change that widens nothing). */
export function plainRequest(method: string, body: unknown): { body?: Record<string, unknown>; headers: Record<string, string> } {
  return hasBody(method) ? { body: proofBody(body), headers: {} } : { headers: {} }
}

/** The proof a request carries, wherever it travels; empty strings when there is none. */
export function proofOf(body: unknown, headers: Record<string, unknown> = {}): Proof {
  const inBody = body && typeof body === 'object' ? (body as Record<string, unknown>)[PROOF_FIELD] : undefined
  const p = inBody && typeof inBody === 'object' ? (inBody as Record<string, unknown>) : {}
  const text = (v: unknown) => (typeof v === 'string' ? v : '')
  return { nonce: text(p.nonce) || text(headers[PROOF_NONCE_HEADER]), signature: text(p.signature) || text(headers[PROOF_SIGNATURE_HEADER]) }
}

/**
 * What an app does with a change that may widen: on the iPhone it signs it with Face ID; on the Mac (and in a
 * development tab) it is a plain request, and the server decides. A change that widens nothing is never signed.
 */
export function proofPlan(platform: 'desktop' | 'linux' | 'mobile' | 'web', widens: boolean): 'sign' | 'plain' {
  return platform === 'mobile' && widens ? 'sign' : 'plain'
}

// ── SHA-256 (FIPS 180-4), for the phone's web view: synchronous, no secure-context requirement ──

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))

/** SHA-256 of the text's UTF-8 bytes, in lower-case hex. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000))
  view.setUint32(padded.length - 4, (bytes.length << 3) >>> 0)
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!
      const y = w[i - 2]!
      w[i] = (w[i - 16]! + (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) + w[i - 7]! + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10))) | 0
    }
    let a = h[0]!
    let b = h[1]!
    let c = h[2]!
    let d = h[3]!
    let e = h[4]!
    let f = h[5]!
    let g = h[6]!
    let hh = h[7]!
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      hh = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] = (h[0]! + a) | 0
    h[1] = (h[1]! + b) | 0
    h[2] = (h[2]! + c) | 0
    h[3] = (h[3]! + d) | 0
    h[4] = (h[4]! + e) | 0
    h[5] = (h[5]! + f) | 0
    h[6] = (h[6]! + g) | 0
    h[7] = (h[7]! + hh) | 0
  }
  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('')
}
