// What a compaction reads of the part of the chat it folds (memory/results.ts compactionTranscript): her words first
// and whole, Faro's up to 3000 characters, and only then the tools' results, whole or addressable. Pages read early
// never leave her later words out of the summary; if even her words do not fit, the cut says so.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { compactionTranscript } = await import('../src/memory/results.ts')

let seq = 0
const at = new Date('2026-12-01T10:00:00Z').toISOString()
const msg = (role: string, content: string, extra: Record<string, unknown> = {}) => ({ id: `m${++seq}`, seq, conversationId: 'c', role, content, source: role === 'user' ? 'mac' : role === 'tool' ? 'tool' : 'agent', hidden: false, createdAt: at, ...extra }) as any
const speaker = (m: any) => (m.role === 'user' ? 'persona' : 'asistente')

test('pages read early never leave her later words out of what the summary is made from', () => {
  const messages = [msg('user', 'Busca vuelos a Lima para la semana que viene.')]
  // Many pages read before she answers: together they are more than the whole summary can hold.
  for (let i = 0; i < 70; i++) {
    messages.push(msg('assistant', '', { toolCalls: [{ id: `c${i}`, name: 'browser_read', arguments: '{}' }] }))
    messages.push(msg('tool', `Página ${i}: ` + 'x'.repeat(2_000), { toolCallId: `c${i}`, toolName: 'browser_read' }))
  }
  messages.push(msg('assistant', 'He encontrado dos opciones: IB6830 el martes y LA2485 el miércoles. ' + 'Detalle. '.repeat(250)))
  messages.push(msg('user', 'Reserva el IB6830 del martes, asiento 14C, y factura a nombre de Pilar Ruiz.'))
  messages.push(msg('assistant', 'De acuerdo, lo preparo.'))
  const text = compactionTranscript(messages, speaker, 120_000)
  assert.match(text, /Reserva el IB6830 del martes, asiento 14C, y factura a nombre de Pilar Ruiz\./)
  assert.match(text, /De acuerdo, lo preparo\./)
  // The results that no longer fit stay addressable, never cut in their middle.
  assert.match(text, /Resultado completo conservado en el mensaje fuente/)
  assert.ok(text.length <= 120_000)
})

test('a long message of hers reaches the summary whole, while Faro\'s long ones keep their 3000 characters', () => {
  const brief = 'Requisitos del proyecto. ' + 'Contexto general. '.repeat(180) + 'IMPORTANTE: el presupuesto máximo es 4.250 euros y la entrega el 12 de enero.'
  assert.ok(brief.length > 3000)
  const long = 'Explicación de Faro. '.repeat(400)
  const text = compactionTranscript([msg('user', brief), msg('assistant', long)], speaker, 120_000)
  assert.match(text, /presupuesto máximo es 4\.250 euros y la entrega el 12 de enero\./)
  assert.ok(!text.includes(long), 'Faro\'s own long reply is shortened')
})

test('if even her words do not fit, they are cut where it says so, never silently', () => {
  const words = Array.from({ length: 6 }, (_, i) => msg('user', `Mensaje ${i}: ` + 'palabra '.repeat(2500)))
  const text = compactionTranscript(words, speaker, 40_000)
  assert.ok(text.length <= 40_000)
  for (let i = 0; i < 6; i++) assert.match(text, new RegExp(`Mensaje ${i}:`), `message ${i} keeps its start`)
  assert.match(text, /caracteres sin incluir/)
})

test('a long run of steps folds into one line before her words are left out', () => {
  const messages = [msg('user', 'Ordena las fotos del viaje por fecha y súbelas al álbum «Lima 2026».')]
  // Six hundred clicks and reads: their own lines alone are more than the whole summary can hold.
  for (let i = 0; i < 600; i++) {
    messages.push(msg('assistant', '', { toolCalls: [{ id: `p${i}`, name: 'computer_click', arguments: '{}' }] }))
    messages.push(msg('tool', `Clic ${i}: ` + 'y'.repeat(300), { toolCallId: `p${i}`, toolName: 'computer_click' }))
  }
  messages.push(msg('user', 'Para cuando llegues a las de Cusco: esas no, déjalas fuera del álbum.'))
  messages.push(msg('assistant', 'Entendido, dejo fuera las de Cusco.'))
  const text = compactionTranscript(messages, speaker, 120_000)
  assert.ok(text.length <= 120_000)
  assert.match(text, /Ordena las fotos del viaje por fecha/)
  assert.match(text, /esas no, déjalas fuera del álbum\./)
  assert.match(text, /Entendido, dejo fuera las de Cusco\./)
  // What ran is still said, with where to find it: how many steps, which tool, and that the results are kept.
  assert.match(text, /tool ×600 /)
  assert.match(text, /"computer_click":600/)
  assert.match(text, /Resultados completos conservados en los mensajes fuente/)
})

/** Faro narrating each step («Hago clic en el campo 3.») with one call each, between her first and last words. */
function narrated(count: number) {
  const messages = [msg('user', 'Rellena el formulario de la matrícula con mis datos de siempre.')]
  for (let i = 0; i < count; i++) {
    messages.push(msg('assistant', `Hago clic en el campo ${i}.`, { toolCalls: [{ id: `n${i}`, name: 'computer_click', arguments: '{}' }] }))
    messages.push(msg('tool', `Campo ${i} marcado.`, { toolCallId: `n${i}`, toolName: 'computer_click' }))
  }
  messages.push(msg('user', 'Un detalle: el apellido es Ruiz con zeta.'))
  messages.push(msg('assistant', 'Corregido: Ruiz, con zeta.'))
  return messages
}

test('steps narrated one call at a time fold before her words are cut, however many there are', () => {
  for (const count of [330, 400, 1500]) {
    const text = compactionTranscript(narrated(count), speaker, 120_000)
    assert.ok(text.length <= 120_000, `${count}: ${text.length}`)
    assert.match(text, /Rellena el formulario de la matrícula con mis datos de siempre\./, `${count}: her first words`)
    assert.match(text, /el apellido es Ruiz con zeta\./, `${count}: her last words`)
    assert.match(text, /Corregido: Ruiz, con zeta\./, `${count}: Faro's answer to them`)
    // What was folded says where its results are.
    if (/tool ×|pasos ×/.test(text)) assert.match(text, /Resultados completos conservados en los mensajes fuente/, `${count}: where the folded steps are`)
    if (count === 1500) assert.match(text, /tool ×|pasos ×/, 'so many steps cannot each keep a line')
  }
  // Few enough to fit: every step keeps its own line.
  assert.doesNotMatch(compactionTranscript(narrated(20), speaker, 120_000), /tool ×|pasos ×/)
})

test('other agents\' notes give way to her words, and say they were left out', () => {
  const messages = Array.from({ length: 30 }, (_, i) => msg('user', `Encargo ${i}: revisa el presupuesto ${i} y dime si cuadra.`))
  const notes = (m: any) => ({ keep: '', extra: `\nLlegó con este mensaje, de otros agentes:\n${'nota larga de un agente. '.repeat(320)}${m.id}` })
  const text = compactionTranscript(messages, speaker, 120_000, notes)
  assert.ok(text.length <= 120_000)
  for (let i = 0; i < 30; i++) assert.match(text, new RegExp(`Encargo ${i}: revisa el presupuesto ${i} y dime si cuadra\\.`))
  assert.match(text, /Notas de otros agentes sin incluir aquí/)
})

test('whatever the mix, the summary\'s input never passes its limit and keeps her last words when they can fit', () => {
  let seed = 7
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
  for (let round = 0; round < 60; round++) {
    const messages: any[] = []
    const count = 20 + Math.floor(random() * 900)
    for (let i = 0; i < count; i++) {
      const kind = random()
      if (kind < 0.15) messages.push(msg('user', `Petición ${i}: ` + 'dato '.repeat(Math.floor(random() * 900))))
      else if (kind < 0.5) messages.push(msg('assistant', random() < 0.4 ? '' : 'Respuesta. '.repeat(Math.floor(random() * 500)), { toolCalls: [{ id: `r${i}`, name: 'browser_read', arguments: '{}' }] }))
      else messages.push(msg('tool', 'x'.repeat(Math.floor(random() * 9000)), { toolCallId: `r${i}`, toolName: random() < 0.5 ? 'browser_read' : 'computer_click' }))
    }
    messages.push(msg('user', 'Última petición: guarda todo en la carpeta Facturas.'))
    const limit = 20_000 + Math.floor(random() * 100_000)
    const text = compactionTranscript(messages, speaker, limit, () => ({ keep: '', extra: random() < 0.1 ? 'n'.repeat(5000) : '' }))
    assert.ok(text.length <= limit, `round ${round}: ${text.length} > ${limit}`)
    assert.match(text, /Última petición: guarda todo en la carpeta Facturas\./, `round ${round}`)
  }
})
