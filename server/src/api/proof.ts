import { createHash } from 'node:crypto'
import type { Db } from '../db.ts'
import type { Principal } from './auth.ts'
import { verifyDeviceSignature } from '../gate/approvals.ts'
import { say } from '../i18n/index.ts'
import { UserError, now } from '../util.ts'
import { proofMessage, proofOf } from '../../../shared/proof.ts'

/*
 * «Narrowing is free from anywhere; widening is hers to prove.» A paired phone's token alone (a stolen unlocked
 * phone, a device that should not have been paired) never widens what Faro may do. Every route that can widen
 * something decides it from the stored value and the requested one (shared/widening.ts) and then asks for one of:
 *
 *   macOnly(who)   — only the Mac app (the admin token, which never leaves the Mac);
 *   requireProof() — the Mac app passes; a paired phone presents a fresh one-use nonce (POST /api/rules/nonce) and
 *                    a Face ID signature (its Secure Enclave key) over the exact request (shared/proof.ts):
 *                    `faro:<METHOD> <path>:v1\n<nonce>\n<sha256 of the canonical JSON body>`.
 *
 * The nonce is consumed by the attempt, whether the signature is good or not, and expires on its own; a signature
 * for one route, body or nonce is useless for another. The body is hashed, never logged.
 *
 * api/http.ts hands every handler a `prove()` already bound to its own request, so a route never names the action
 * itself and cannot bind the wrong one.
 */

export interface ProofRequest {
  method: string
  /** The path as it arrived (no query): the agent, item or conversation it names is part of what is signed. */
  path: string
  body: unknown
  headers?: Record<string, unknown>
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Throws 403 unless the caller is the Mac app or a paired phone that signed exactly this request with Face ID. */
export function requireProof(db: Db, who: Principal, request: ProofRequest): void {
  if (who.kind === 'desktop') return
  const { nonce, signature } = proofOf(request.body, request.headers)
  const fresh = !!nonce && !!db.get('SELECT nonce FROM nonces WHERE nonce = ? AND expires_at > ?', nonce, now())
  // One use, whatever comes next: a nonce that was presented is gone.
  if (nonce) db.run('DELETE FROM nonces WHERE nonce = ?', nonce)
  if (!fresh || !signature || !who.publicKey || !verifyDeviceSignature(who.publicKey, proofMessage(request.method, request.path, nonce, request.body, sha256), signature)) {
    throw new UserError(say('http.pruebaDeFaceId'), 403)
  }
}

/** The one-use number a request carries, if any, is used up by having been sent (api/http.ts, after every handler). */
export function spendProof(db: Db, body: unknown, headers: Record<string, unknown> = {}): void {
  const { nonce } = proofOf(body, headers)
  if (nonce) db.run('DELETE FROM nonces WHERE nonce = ?', nonce)
}

/** Throws 403 unless the caller is the Mac app: for what a phone never changes, with or without Face ID. */
export function macOnly(who: Principal): void {
  if (who.kind !== 'desktop') throw new UserError(say('http.soloDesdeLaMac'), 403)
}

/** A `prove()` for one request: asked more than once (two settings in one PATCH), the nonce is spent once. */
export function proverFor(db: Db, who: Principal, request: ProofRequest): () => void {
  let proven = false
  return () => {
    if (proven) return
    requireProof(db, who, request)
    proven = true
  }
}
