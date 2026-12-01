import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHECKED_DIRS } from '../src/integrity.ts'
import { SecretVault, SecretsUnavailable, type Cipher } from '../src/secret-vault.ts'

test('Ola 4: CHECKED_DIRS includes LockedUse', () => {
  assert.ok(CHECKED_DIRS.includes('LockedUse'))
})

test('Ola 4: SecretVault preserves secrets.enc untouched when Keychain becomes unavailable mid-decrypt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ola4-vault-'))
  try {
    const file = join(dir, 'secrets.enc')
    let keychainUp = true
    const cipher: Cipher = {
      available: async () => keychainUp,
      encrypt: async (plain) => Buffer.from(plain, 'utf8'),
      decrypt: async () => {
        // Simulate Keychain locking between initial available() check and decrypt().
        keychainUp = false
        throw new Error('keychain locked')
      },
    }
    writeFileSync(file, 'encrypted-payload')
    const vault = new SecretVault({ file, cipher })
    await assert.rejects(vault.get('provider:openai'), SecretsUnavailable)
    assert.equal(readFileSync(file, 'utf8'), 'encrypted-payload')
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('unreadable')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Ola 4: Desktop main.ts wires crashReporter, global handlers, powerMonitor resume wake, audio-only permission check and clean shutdown', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  assert.match(main, /crashReporter\.start\(\{ submitURL: '', uploadToServer: false/)
  assert.match(main, /process\.on\('uncaughtException'/)
  assert.match(main, /process\.on\('unhandledRejection'/)
  assert.match(main, /app\.on\('child-process-gone'/)
  assert.match(main, /powerMonitor\.on\('resume', \(\) => tailnet\.woke\(\)\)/)
  assert.match(main, /details\.mediaType === 'audio'/)
  assert.match(main, /Promise\.allSettled\(\[[\s\S]*?tailnet\.stop\(\)[\s\S]*?server\.stop\(\)/)
})
