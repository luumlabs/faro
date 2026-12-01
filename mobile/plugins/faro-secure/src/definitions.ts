// TypeScript definitions for the FaroSecure Capacitor plugin (iOS only).
// Native implementation: ios/Sources/FaroSecurePlugin/FaroSecurePlugin.swift
// The UI declares the same interface in ui/src/api/platform.ts and registers it with
// registerPlugin('FaroSecure'); keep both in sync.

import { registerPlugin } from '@capacitor/core'

export interface ApprovalPublicKey {
  /** base64 of the P-256 SubjectPublicKeyInfo DER (what the server's createPublicKey({format:'der', type:'spki'}) reads). */
  publicKey: string
  /** true on a device (Secure Enclave + Face ID); false on the Simulator (software key). */
  secureEnclave: boolean
}

/** Error codes used when a call rejects (`err.code`). */
export type FaroSecureErrorCode =
  | 'NO_KEY' // no approval key yet: pair again
  | 'USER_CANCEL' // the user dismissed Face ID
  | 'AUTH_FAILED' // Face ID did not recognize the user
  | 'BIOMETRY_UNAVAILABLE' // Face ID / passcode not set up, or locked out
  | 'SIGN_FAILED' // e.g. key invalidated because the enrolled faces changed
  | 'KEYCHAIN_ERROR'
  | 'CRYPTO_ERROR'
  | 'INVALID_ARGUMENT'

export interface FaroSecurePlugin {
  /**
   * Creates (replacing any previous one) the device's P-256 approval key. `pending`: the new key is kept beside
   * the current one, which keeps signing, until `commitKey` (after the Mac accepted the pairing) or `discardKey`.
   */
  createKey(options?: { pending?: boolean }): Promise<ApprovalPublicKey>
  /** Promotes the pending key if its public key is `publicKey`; `committed` also when it already is the approval key. */
  commitKey(options: { publicKey: string }): Promise<{ committed: boolean }>
  /** Drops the pending key; the approval key is untouched. */
  discardKey(): Promise<void>
  /** The current approval key, or `publicKey: null` if there is none. */
  publicKey(): Promise<{ publicKey: string | null; secureEnclave: boolean }>
  /**
   * Face ID, then ECDSA P-256 / SHA-256 over the UTF-8 bytes of `message`.
   * `signature` is base64 of the DER-encoded signature (crypto.verify('sha256', msg, key, sig)).
   */
  sign(options: { message: string; reason: string; lang?: string }): Promise<{ signature: string }>
  /** Face ID (or passcode). `ok: false` if the user cancelled or was not recognized. */
  authenticate(options: { reason: string }): Promise<{ ok: boolean }>
  /** Keychain (service "faro.secure.items", this device only, while unlocked). */
  setItem(options: { key: string; value: string }): Promise<void>
  getItem(options: { key: string }): Promise<{ value: string | null }>
  removeItem(options: { key: string }): Promise<void>
  /** UIDevice.current.name (generic "iPhone" on iOS 16+ without the user-assigned-device-name entitlement). */
  deviceName(): Promise<{ name: string; simulator: boolean }>
}

export const FaroSecure = registerPlugin<FaroSecurePlugin>('FaroSecure')
