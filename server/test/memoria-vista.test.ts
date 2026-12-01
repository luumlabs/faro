import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { displayText, migrateProfileVoice, secondPersonProfile, toSecondPerson, withPerson } = await import('../src/memory/view.ts')

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-vista-'))
  const app = new App({ dataDir: dir })
  return { app, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('memoria: facts read in the second person', () => {
  const pairs: [string, string][] = [
    ['Vive en Austin con su pareja', 'Vives en Austin con tu pareja'],
    ['Se llama Hermes y vive en Valencia.', 'Te llamas Hermes y vives en Valencia.'],
    ['Su hermana Ana cumple años el 14 de marzo', 'Tu hermana Ana cumple años el 14 de marzo'],
    ['No le gusta madrugar', 'No te gusta madrugar'],
    ['Prefiere que le hablen de tú', 'Prefieres que te hablen de tú'],
    ['Nació en Sevilla', 'Naciste en Sevilla'],
    ['Estudió diseño en Madrid', 'Estudiaste diseño en Madrid'],
    ['Se mudó a Austin el mes pasado', 'Te mudaste a Austin el mes pasado'],
    ['Ana es su hermana', 'Ana es tu hermana'],
    ['Es diseñadora. Vive en Valencia; tiene dos gatos.', 'Eres diseñadora. Vives en Valencia; tienes dos gatos.'],
  ]
  for (const [third, second] of pairs) assert.equal(toSecondPerson(third), second)
  // What is not about the person stays as it is.
  assert.equal(toSecondPerson('Ana cumple el 14 de marzo'), 'Ana cumple el 14 de marzo')
  assert.equal(toSecondPerson('Soy alérgico a la penicilina'), 'Soy alérgico a la penicilina')
  // «» quotes, inline code kept for Markdown, and no internal ids.
  assert.equal(displayText('Quiere usar `convertir` en "Atajos" (mem_8ide5xayjatgqx)'), 'Quieres usar `convertir` en «Atajos»')
})

test('memoria: an old third-person profile is rewritten once, under «Sobre ti», keeping what the person wrote', () => {
  const old = '# Sobre mi persona\n\n## Quién es\n- Se llama Hermes.\n- Vive en Valencia (zona horaria Europe/Madrid).\n- Zona horaria: Europe/Madrid\n\n## Sus personas\n- Su hermana Ana cumple años el 14 de marzo.\n\n## Cómo ayudarle\nNo le escribas antes de las 9.'
  const next = secondPersonProfile(old, ['Cómo ayudarle'])
  assert.equal(next.content, '## Sobre ti\n- Te llamas Hermes.\n- Vives en Valencia.\n\n## Tus personas\n- Tu hermana Ana cumple años el 14 de marzo.\n\n## Cómo ayudarte\nNo le escribas antes de las 9.')
  assert.deepEqual(next.locked, ['Cómo ayudarte'])
  assert.doesNotMatch(next.content, /Quién|zona horaria|Europe\//)

  const { app, cleanup } = fresh()
  app.memory.setProfile(old)
  app.db.setSetting('memory.profileLocked', ['Cómo ayudarle'])
  app.seed()
  assert.match(app.memory.profile().content, /^## Sobre ti\n- Te llamas Hermes\./)
  assert.deepEqual(app.db.setting('memory.profileLocked', []), ['Cómo ayudarte'])
  // Once: a later profile is left alone.
  app.memory.setProfile('## Quién es\n- Se llama Hermes.')
  migrateProfileVoice(app)
  assert.equal(app.memory.profile().content, '## Quién es\n- Se llama Hermes.')
  cleanup()
})

test('memoria: the name goes under one «Sobre ti», never a second heading', () => {
  const out = withPerson({ content: '## Sobre ti\nTe llamas Hermes.\n- Trabajas en Google.\n\n## Quién eres\n- Vives en Lima.', version: 2 }, { name: 'Hermes', city: 'Valencia' })
  assert.equal(out, '## Sobre ti\nTe llamas Hermes y vives en Valencia.\n- Trabajas en Google.')
})
