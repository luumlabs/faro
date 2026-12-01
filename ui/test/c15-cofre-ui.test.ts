import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tIn } from '../src/i18n/index.ts'
import * as logic from '../src/ajustes/logic.ts'
import type { VaultItem } from '../src/ajustes/logic.ts'

test('vaultFilter searches by name, site, user, brand/last4 and type without touching secrets', () => {
  const vaultFilter = (logic as any).vaultFilter as (items: VaultItem[], query: string, kind?: 'all' | 'password' | 'email_code' | 'card', now?: number) => VaultItem[]
  assert.equal(typeof vaultFilter, 'function', 'vaultFilter must be exported from ajustes/logic.ts')

  const now = Date.parse('2026-11-22T12:00:00Z')
  const items: VaultItem[] = [
    { id: 'v1', kind: 'login', label: 'Proton Mail', domains: ['proton.me', 'pass.proton.me'], username: 'ana@proton.me', authMethod: 'password', brand: null, last4: null, agents: ['a1'], expiresAt: null } as any,
    { id: 'v2', kind: 'login', label: 'Substack', domains: ['substack.com'], username: 'lectura@example.com', authMethod: 'email_code', brand: null, last4: null, agents: ['a1'], expiresAt: '2026-10-01T00:00:00Z' } as any,
    { id: 'v3', kind: 'card', label: 'Visa Casa', domains: [], username: null, brand: 'Visa', last4: '4242', agents: ['a1'], expiresAt: null } as any,
  ]

  assert.deepEqual(vaultFilter(items, '', 'all', now).map((i) => i.id), ['v1', 'v2', 'v3'])
  assert.deepEqual(vaultFilter(items, 'pass.proton', 'all', now).map((i) => i.id), ['v1'])
  assert.deepEqual(vaultFilter(items, 'lectura@', 'all', now).map((i) => i.id), ['v2'])
  assert.deepEqual(vaultFilter(items, '4242', 'all', now).map((i) => i.id), ['v3'])
  // Type & status words (including accent-insensitive matching)
  assert.deepEqual(vaultFilter(items, 'codigo', 'all', now).map((i) => i.id), ['v2'])
  assert.deepEqual(vaultFilter(items, 'contrasena', 'all', now).map((i) => i.id), ['v1'])
  assert.deepEqual(vaultFilter(items, 'tarjeta', 'all', now).map((i) => i.id), ['v3'])
  assert.deepEqual(vaultFilter(items, 'caducada', 'all', now).map((i) => i.id), ['v2'])
  // Explicit kind filter combined with query
  assert.deepEqual(vaultFilter(items, '', 'email_code', now).map((i) => i.id), ['v2'])
  assert.deepEqual(vaultFilter(items, '', 'card', now).map((i) => i.id), ['v3'])
  assert.deepEqual(vaultFilter(items, '', 'password', now).map((i) => i.id), ['v1'])
  assert.deepEqual(vaultFilter(items, 'proton', 'card', now).map((i) => i.id), [])
})

test('vaultBadges produces discreet editorial tags for type and expiry in es and en', () => {
  const vaultBadges = (logic as any).vaultBadges as (item: VaultItem, now?: number) => { text: string; tone: 'neutral' | 'code' | 'warn' }[]
  assert.equal(typeof vaultBadges, 'function', 'vaultBadges must be exported from ajustes/logic.ts')

  const now = Date.parse('2026-11-22T12:00:00Z')
  const pw: any = { id: 'v1', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'dev', authMethod: 'password', brand: null, last4: null, expiresAt: null }
  const code: any = { id: 'v2', kind: 'login', label: 'Substack', domains: ['substack.com'], username: 'a@b.c', authMethod: 'email_code', brand: null, last4: null, expiresAt: '2026-10-01T00:00:00Z' }
  const card: any = { id: 'v3', kind: 'card', label: 'Visa', domains: [], username: null, brand: 'Visa', last4: '4242', expiresAt: '2026-12-15T00:00:00Z' }

  assert.deepEqual(vaultBadges(pw, now), [{ text: 'Contraseña', tone: 'neutral' }])
  assert.deepEqual(vaultBadges(code, now), [
    { text: 'Código al correo', tone: 'code' },
    { text: 'Caducada', tone: 'warn' },
  ])
  const cardBadgesEs = vaultBadges(card, now)
  assert.equal(cardBadgesEs[0]?.text, 'Tarjeta')
  assert.equal(cardBadgesEs[0]?.tone, 'neutral')
  assert.match(cardBadgesEs[1]?.text ?? '', /Caduca/i)
  assert.equal(cardBadgesEs[1]?.tone, 'neutral')

  // English translations exist for all editorial tags and edit/search labels
  assert.equal(tIn('en', 'ajustes.etiquetaContrasena' as any), 'Password')
  assert.equal(tIn('en', 'ajustes.etiquetaCodigo' as any), 'Email code')
  assert.equal(tIn('en', 'ajustes.etiquetaTarjeta' as any), 'Card')
  assert.equal(tIn('en', 'ajustes.etiquetaCaducada' as any), 'Expired')
})
