import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * What the model reads is a surface like any other, and it drifts quietly: a tool is renamed and the instructions
 * still name the old one; a section grows a paragraph at a time until the prompt costs twice as much and says less.
 * (The idea is from DeepSeek's dsh-superagent prototype, tests/model-surface.spec.ts; none of its code is used.)
 *
 *  - Every tool the instructions name is one the agent really has.
 *  - The instructions fit a budget, so growing them is a decision somebody takes on purpose, here.
 *  - So do the tools' own descriptions, and no two parameters repeat a paragraph: what many tools share is said once.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { toolsFor } = await import('../src/tools/registry.ts')

/** Words written like a tool name that are not tools: parameters, enum values and fields the instructions explain. */
const NOT_TOOLS = new Set([
  'user_action', 'email_code', 'screen_locked', 'wait_seconds', 'mensaje_de_agente', 'needs_you', 'por_que_ahora', 'viaje_hoy', 'alguien_espera',
  'plazo_antes_del_resumen', 'lo_pidio', 'vigente_hasta', 'urgente_de_noche', 'termina_cuando', 'para_que',
])

/** Characters of the whole system prompt of a main agent with every tool group, per mode. Raise on purpose only. */
const BUDGET = { auto: 23_000, ask: 21_500 }
/**
 * Characters of every tool's name, description and parameters together: what rides along on each turn besides the prompt.
 * Lowered from 121 000 when the descriptions were cut to short options (12 Nov 2026: about 99 800 here). Raised by
 * 500 on 16 Nov 2026 for showing her videos and sounds (the files piece says so) and finding her files (mac_find_files),
 * and by 1 100 the same day for putting her verification codes without the model seeing them (browser_code, mac_code).
 * Raised by 100 on 17 Nov 2026 for milestones and flows in a chart, a sentence quoted from a link's page, a slide's
 * notes and trend, and her photos in the files piece; shorter wording in the three visual tools paid the rest.
 * Raised by 100 the same day for the buttons of a routine the agent proposes: it writes them, and each says what it
 * schedules (ask_person, opciones[].rutina); the tool's own line about it got shorter.
 * Raised by 400 on 22 Nov 2026 for managing Faro's own shell processes (shell_processes, shell_stop, and session/replace
 * on shell_run), offset by shortening shell_run's description.
 * Raised by 310 on 23 Nov 2026 for three new pieces she asked for, so Faro can draw what it would otherwise tell: a
 * ficha, the weather and a journey (facts, weather, route), one short line each in show_chart's guide.
 */
const SPECS_BUDGET = 103_510

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-superficie-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  return { app, main: app.agents.get(main.id) }
}

for (const mode of ['auto', 'ask'] as const) {
  test(`the instructions only name tools the agent has, and fit their budget (${mode})`, async () => {
    const { app, main } = fresh()
    try {
      app.db.setSetting('autonomy', mode)
      const tools = toolsFor(app, main)
      const names = new Set(tools.map((t) => t.name))
      const prompt = systemPrompt(app, main, tools)
      const named = [...new Set(prompt.match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])]
      assert.ok(named.length > 30, 'the instructions do name tools')
      const unknown = named.filter((word) => !names.has(word) && !NOT_TOOLS.has(word))
      assert.deepEqual(unknown, [], `the instructions name ${unknown.join(', ')}: not a tool this agent has (renamed or removed?). If it is a parameter or a value, add it to NOT_TOOLS.`)
      // An entry of NOT_TOOLS that became a real tool would hide a rename: keep the list honest.
      assert.deepEqual([...NOT_TOOLS].filter((word) => names.has(word)), [])
      assert.ok(prompt.length <= BUDGET[mode], `the system prompt is ${prompt.length} characters, over its budget of ${BUDGET[mode]} (${mode}). Cut something, or raise the budget on purpose.`)
      const specs = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))).length
      assert.ok(specs <= SPECS_BUDGET, `the tools' descriptions are ${specs} characters, over their budget of ${SPECS_BUDGET}. Cut something, or raise the budget on purpose.`)
      // A long description shared by many parameters is paid once per tool, every turn: it belongs in the prompt, once.
      const repeated = new Map<string, number>()
      const walk = (schema: any) => {
        if (!schema || typeof schema !== 'object') return
        if (typeof schema.description === 'string') repeated.set(schema.description, (repeated.get(schema.description) ?? 0) + 1)
        for (const v of Object.values(schema.properties ?? {})) walk(v)
        walk(schema.items)
      }
      for (const t of tools) for (const v of Object.values((t.parameters as any)?.properties ?? {})) walk(v)
      const heavy = [...repeated].filter(([text, times]) => times > 2 && text.length * times > 1500).map(([text, times]) => `${times}× «${text.slice(0, 60)}…»`)
      assert.deepEqual(heavy, [], 'a parameter description repeated across tools costs more than 1500 characters a turn')
    } finally {
      await app.stop().catch(() => undefined)
    }
  })
}

test('an agent without the payments group is not offered the money tools', async () => {
  const { app, main } = fresh()
  try {
    const without = app.agents.update(main.id, { tools: main.tools.filter((g) => g !== 'payments') } as any)
    const tools = toolsFor(app, without)
    assert.ok(!tools.some((t) => t.name === 'purchase_authorize' || t.name === 'payment_authorize'))
  } finally {
    await app.stop().catch(() => undefined)
  }
})
