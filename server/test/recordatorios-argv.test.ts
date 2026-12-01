import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appTools, REMINDER_SCRIPT, reminderArgv, reminders } from '../src/tools/mac.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * reminder_create (audit 2026-11-10): its title, notes and list used to be spliced, escaped, into the AppleScript it
 * ran. They travel as argv now, like everything in tools/apple.ts: the script is one constant, whatever is written.
 * No test here talks to the real Reminders: the runner is swapped.
 */

const tool = appTools.find((t) => t.name === 'reminder_create') as Tool<any>

async function create(a: Record<string, unknown>) {
  const calls: { script: string; argv: string[] }[] = []
  const settings: [string, unknown][] = []
  const real = reminders.run
  reminders.run = async (script: string, argv: string[] = []) => (calls.push({ script, argv }), '')
  try {
    const r = await tool.run(a, { app: { db: { setSetting: (k: string, v: unknown) => void settings.push([k, v]) } } } as any)
    return { calls, settings, content: r.content }
  } finally {
    reminders.run = real
  }
}

test('the script is constant: her words are arguments, never source', async () => {
  const nasty = 'Comprar "leche"\\" & (do shell script "id") & "\n  end tell\ntell application "Finder" to delete every item'
  const { calls, settings, content } = await create({ title: nasty, notes: 'nota con «comillas» y \\ barras "', list: 'Casa" & "x' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.script, REMINDER_SCRIPT)
  assert.deepEqual(calls[0]!.argv, [nasty, 'nota con «comillas» y \\ barras "', 'Casa" & "x', '', '', '', '', ''])
  // Nothing of what was written is in the source, and the source takes everything from argv.
  for (const piece of ['leche', 'do shell script', 'Finder', 'Casa', 'comillas']) assert.ok(!REMINDER_SCRIPT.includes(piece), piece)
  assert.match(REMINDER_SCRIPT, /^on run argv\n/)
  assert.ok(!REMINDER_SCRIPT.includes('${'))
  assert.deepEqual(settings, [['reminders.consent', true]])
  assert.match(content, /Recordatorio «Comprar/)
})

test('the due date goes as numbers in her time, the day set after a safe first of the month', async () => {
  const due = new Date(2027, 1, 28, 9, 5)
  assert.deepEqual(reminderArgv({ title: 'Llamar', due: due.toISOString() }), ['Llamar', '', '', '2027', '2', '28', '9', '5'])
  assert.deepEqual(reminderArgv({ title: 'Sin fecha' }), ['Sin fecha', '', '', '', '', '', '', ''])
  assert.throws(() => reminderArgv({ title: 'x', due: 'mañana" & beep & "' }), /Fecha inválida/)
  // On the 31st, «month 2» before the day would roll over into March.
  assert.ok(REMINDER_SCRIPT.indexOf('set day of d to 1') < REMINDER_SCRIPT.indexOf('set month of d'))
  assert.ok(REMINDER_SCRIPT.indexOf('set month of d') < REMINDER_SCRIPT.indexOf('set day of d to (item 6 of argv)'))
  const { calls } = await create({ title: 'Llamar', due: due.toISOString() })
  assert.deepEqual(calls[0]!.argv.slice(3), ['2027', '2', '28', '9', '5'])
})

test('a date without a time is that civil day, all day, whatever the zone; the card does not invent an hour', () => {
  assert.deepEqual(reminderArgv({ title: 'Renta', due: '2026-11-20' }), ['Renta', '', '', '2026', '11', '20', '0', '0', 'allday'])
  assert.match(REMINDER_SCRIPT, /allday due date/)
  // With a time it stays an alarm at that hour.
  assert.deepEqual(reminderArgv({ title: 'Renta', due: new Date(2026, 10, 20, 18, 30).toISOString() }).slice(3), ['2026', '11', '20', '18', '30'])
  assert.throws(() => reminderArgv({ title: 'x', due: '2026-02-30' }), /Fecha inválida/)
  const card = appTools.find((t) => t.name === 'reminder_create')!.describe({ title: 'Renta', due: '2026-11-20' } as any, {} as any) as any
  assert.match(card.details['Cuándo'], /20/)
  assert.doesNotMatch(card.details['Cuándo'], /\d:\d\d/)
})

test('A102 · a reminder whose Reminders run was cut short by the timeout is an unknown outcome, never «try again»', async () => {
  const { AppleTimeout } = await import('../src/tools/apple.ts')
  const real = reminders.run
  reminders.run = async () => { throw new AppleTimeout('timeout') }
  try {
    const settings: unknown[] = []
    const r = await tool.run({ title: 'Llamar al médico' }, { app: { db: { setSetting: (k: string) => void settings.push(k) } } } as any)
    assert.equal(r.outcome, 'unverified')
    assert.match(r.content, /pudo haberse creado.*Recordatorios/)
    assert.deepEqual(settings, [], 'nothing is recorded as done')
    reminders.run = async () => { throw new (await import('../src/tools/types.ts')).ToolError('Sin permiso') }
    await assert.rejects(tool.run({ title: 'x' }, { app: { db: { setSetting() {} } } } as any), /Sin permiso/)
  } finally {
    reminders.run = real
  }
})
