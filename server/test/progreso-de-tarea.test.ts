import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * The progress of a task (C3) and live steering (C9), as the audit «runtime» asked them to behave:
 *  - the index of a FINISHED task is never put into a later turn, and what the model reads of an OPEN one is a fact;
 *  - what she decides on an approval settles the progress, and the follow-up turn goes on with the same task: the
 *    internal «[Tu persona aprobó …]» line is never its goal; in whatever order she decides several asks, while
 *    something else runs, or before Faro went down;
 *  - what she reads of the progress is in her language and does not depend on a list of Spanish words; a message of a
 *    few words goes on with an open task in any language (answered in words alone, it leaves the task as it was);
 *  - «verified» is only said of a step that showed an effect;
 *  - an incognito chat ships no goal or step titles in the sessions list;
 *  - when she writes mid-turn, only the steps with a side effect wait: reads finish.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { selfTools } = await import('../src/tools/self.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { pendingItem, pendingTitle, readPending, formatTaskProgressIndex, normalizeTaskProgress } = await import('../../shared/task-progress.ts')
const { bus } = await import('../src/bus.ts')
const { agentTools } = await import('../src/tools/agents.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown> }
let script: (req: ChatRequest, turnIndex: number) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let callCounter = 0

PROVIDERS.push({
  id: 'fake-progreso',
  label: 'Fake progreso',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push({ ...req, messages: [...req.messages] })
    const r = script(req, requests.length)
    if (r.hold) await r.hold
    const k = ++callCounter
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 2, cachedInput: 0 },
      message: {
        role: 'assistant',
        content: r.text ?? '',
        toolCalls: r.calls?.map((c, i) => ({ id: `prg_${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })),
      },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function gate() {
  let open!: () => void
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-progreso-'))
  dirs.push(dir)
  requests.length = 0
  script = () => ({ text: 'ok' })
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.model', { provider: 'fake-progreso', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('turn.burstMs', 0)
  const agent = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-progreso', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { provider: 'fake-progreso', model: 'm', reasoning: 'off' } as any)
  return { app, agent: app.agents.get(agent.id) }
}

function patchCoreTool(name: string, run: (args: any, ctx: any) => Promise<any>) {
  const tool = [...coreTools, ...selfTools].find((t) => t.name === name)!
  const original = tool.run
  ;(tool as any).run = run
  return () => void ((tool as any).run = original)
}

const lastUserOf = (req: ChatRequest) => req.messages.filter((m) => m.role === 'user').at(-1)!.content
const idle = (app: InstanceType<typeof App>, id: string) => !app.runtime.isRunning(id)

function assertPaired(messages: { role: string; toolCalls?: { id: string }[]; toolCallId?: string }[]) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue
    for (let j = 0; j < m.toolCalls.length; j++) {
      const res = messages[i + 1 + j]
      assert.equal(res?.role, 'tool', `missing tool result for ${m.toolCalls[j]!.id}`)
      assert.equal(res?.toolCallId, m.toolCalls[j]!.id)
    }
  }
}

// ── what a pending item is ─────────────────────────────────────────────────────────────────────────────────────

test('a pending item is its kind and the step title, one line, and survives being stored and read back', () => {
  const title = `Guardar   en tu\nmemoria «${'x'.repeat(200)}»`
  const item = pendingItem('approval', title)
  assert.deepEqual(readPending(item), { kind: 'approval', title: pendingTitle(title) })
  assert.ok(pendingTitle(title).length <= 101)
  assert.doesNotMatch(item, /\s{2}|\n/)
  // The shape every reader of `pending` already keeps: normalizing it again changes nothing.
  const p = normalizeTaskProgress({ status: 'done', done: [], pending: [item], steps: 1, round: 1, updatedAt: 'x' })
  assert.deepEqual(p.pending, [item])
  // What an earlier build stored (a label in Spanish, no kind) is only a title; a title that looks like a kind is read by its first one.
  assert.deepEqual(readPending('Verificar: Avisar: Hola'), { title: 'Verificar: Avisar: Hola' })
  assert.deepEqual(readPending(pendingItem('verify', 'verify: algo')), { kind: 'verify', title: 'verify: algo' })
})

// ── 2 · the index of a finished task ─────────────────────────────────────────────────────────────────────────

function seedCompacted(app: InstanceType<typeof App>, agentId: string, status: 'done' | 'stopped') {
  const c = app.conversations.create(agentId)
  for (let i = 0; i < 4; i++) {
    app.conversations.add(c.id, { role: 'user', content: `mensaje viejo ${i}`, source: 'mac' })
    app.conversations.add(c.id, { role: 'assistant', content: `respuesta vieja ${i}`, source: 'agent' })
  }
  app.conversations.update(c.id, { summary: '- Resumen previo de la conversación.', summaryUntil: app.conversations.messages(c.id).at(-1)!.seq })
  app.conversations.setTaskProgress(c.id, {
    status,
    goal: 'Revisa las facturas de octubre de la tienda de prueba y envía el informe',
    done: Array.from({ length: 8 }, (_, i) => `Paso hecho número ${i + 1} de la tarea anterior`),
    pending: [pendingItem('verify', 'Enviar informe a contabilidad'), pendingItem('approval', 'Enviar correo a Marta')],
    lastVerified: 'Paso hecho número 8 de la tarea anterior',
    steps: 14,
    round: 1,
    updatedAt: new Date().toISOString(),
  })
  return c
}

test('2: the index of a finished task does not ride into later unrelated turns of a compacted chat, nor pile up in the history', async () => {
  const { app, agent } = setup()
  try {
    const c = seedCompacted(app, agent.id, 'done')
    script = () => ({ text: 'Son las 9.' })
    for (let i = 0; i < 5; i++) {
      requests.length = 0
      app.runtime.send(c.id, { text: `pregunta nueva sin relación número ${i}`, source: 'mac' })
      await until(() => idle(app, c.id) && requests.length >= 1)
      const users = requests[0]!.messages.filter((m) => m.role === 'user').map((m) => m.content)
      assert.equal(users.filter((u) => u.includes('Progreso de la tarea')).length, 0, `turn ${i}`)
    }
    // Nothing of it was kept in what was stored either: nothing to replay.
    assert.ok(app.conversations.messages(c.id, { includeHidden: true }).every((m) => !m.context.includes('Progreso de la tarea')))
  } finally {
    app.db.close()
  }
})

test('2: a task that is still open is told to the model as a fact, once, and a closed index already stored is not replayed', async () => {
  const { app, agent } = setup()
  try {
    const c = seedCompacted(app, agent.id, 'stopped')
    script = () => ({ text: 'Dime.' })
    app.runtime.send(c.id, { text: 'una pregunta cualquiera sobre otra cosa', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 1)
    const first = lastUserOf(requests[0]!)
    assert.match(first, /<contexto>[\s\S]*Progreso de la tarea \(estado: stopped[\s\S]*Objetivo: Revisa las facturas[\s\S]*<\/contexto>/)
    assert.match(first, /Pendiente: Verificar: Enviar informe a contabilidad · Esperando aprobación: Enviar correo a Marta/)
    assert.doesNotMatch(requests[0]!.system, /Progreso de la tarea/)

    // The next turn already has it in the history: it is not written a second time.
    requests.length = 0
    app.runtime.send(c.id, { text: 'otra pregunta distinta de la anterior', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 1)
    const copies = requests[0]!.messages.filter((m) => m.role === 'user' && m.content.includes('Progreso de la tarea')).length
    assert.equal(copies, 1)

    // A closed index stored by an earlier build is left out when the history is replayed.
    const old = app.conversations.add(c.id, { role: 'user', content: 'hola', source: 'mac' })
    app.conversations.updateMessage(old.id, { context: `<contexto>\nAhora: lunes\nCanal: Mac\n${formatTaskProgressIndex({ status: 'done', goal: 'Tarea vieja', done: ['Paso'], pending: [], steps: 2, round: 1, updatedAt: new Date().toISOString() })}\nAprobaciones pendientes de tu persona: 1\n</contexto>` })
    const replay = app.conversations.history(app.conversations.get(c.id), false).find((m) => m.content.startsWith('hola'))!.content
    assert.doesNotMatch(replay, /Progreso de la tarea|Tarea vieja/)
    assert.match(replay, /Aprobaciones pendientes de tu persona: 1/, 'the rest of its context stays')
  } finally {
    app.db.close()
  }
})

// ── 3 · an approval she decides settles the progress ─────────────────────────────────────────────────────────

/** Turn 1 asks her permission (memory_remember in a chat that read outside content); she decides; the follow-up turn runs. */
async function approvalFlow(decision: 'approve' | 'deny', followUpTool: boolean, decideWhileRunning = false) {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  const slow = gate()
  let did = false
  try {
    script = (req) => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      const tools = req.messages.filter((m) => m.role === 'tool').length
      if (lastUser.startsWith('Recuerda') && !tools) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] }
      // While the first turn still works on something else, her yes or no arrives.
      if (decideWhileRunning && lastUser.startsWith('Recuerda') && tools === 1) return { hold: slow.p, calls: [{ name: 'task_list', args: {} }] }
      if (followUpTool && !did && tools >= 1 && !lastUser.startsWith('Recuerda')) {
        did = true
        return { calls: [{ name: 'task_list', args: {} }] }
      }
      return { text: 'Hecho' }
    }
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1)
    if (decideWhileRunning) {
      await until(() => requests.length >= 2)
      app.approvals.decide(app.approvals.list('pending')[0]!.id, decision, { by: 'desktop', strong: false })
      await until(() => !app.approvals.pendingCount())
      slow.open()
    } else {
      await until(() => idle(app, c.id))
      const waiting = app.conversations.get(c.id).taskProgress!
      assert.deepEqual(waiting.pending.map((p) => readPending(p).kind), ['approval'], 'turn 1 lists the step as waiting for her')
      app.approvals.decide(app.approvals.list('pending')[0]!.id, decision, { by: 'desktop', strong: false })
    }
    await until(() => requests.length >= (decideWhileRunning ? 3 : 2))
    await until(() => !app.runtime.running().length)
    return app.conversations.get(c.id).taskProgress!
  } finally {
    slow.open()
    restore()
    app.db.close()
  }
}

test('3: once she approved or refused the step, the progress no longer lists it as waiting', async () => {
  for (const d of ['approve', 'deny'] as const) {
    const p = await approvalFlow(d, false)
    assert.ok(!p.pending.some((x) => readPending(x).kind === 'approval'), `${d}: ${JSON.stringify(p.pending)}`)
    assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe', `${d}: the goal stays hers`)
    assert.equal(p.status, 'done', `${d}: the follow-up ended the task`)
  }
})

test('3: the follow-up turn goes on with the same task: its goal is not the internal «[Tu persona aprobó …]» line', async () => {
  for (const d of ['approve', 'deny'] as const) {
    const p = await approvalFlow(d, true)
    assert.doesNotMatch(p.goal ?? '', /^\[Tu persona/)
    assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe', d)
    assert.ok(p.steps >= 2, `${d}: the first turn's steps are still counted (${p.steps})`)
    assert.ok(!p.pending.some((x) => readPending(x).kind === 'approval'))
  }
  const approved = await approvalFlow('approve', true)
  assert.ok(approved.done.some((x) => /Guardar en tu memoria/.test(x)), `the approved step is listed as done: ${JSON.stringify(approved.done)}`)
})

test('3: her answer arriving while the first turn is still working settles the progress and keeps the task', async () => {
  for (const d of ['approve', 'deny'] as const) {
    const p = await approvalFlow(d, true, true)
    assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe', d)
    assert.ok(!p.pending.some((x) => readPending(x).kind === 'approval'), `${d}: ${JSON.stringify(p.pending)}`)
    assert.equal(p.status, 'done')
  }
})

test('3: a turn that only goes on after something (nothing of hers to name it) never takes a goal from its own words', async () => {
  const { app, agent } = setup()
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  try {
    const c = app.conversations.create(agent.id)
    script = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: 'Visto.' } : { calls: [{ name: 'task_list', args: {} }] })
    app.runtime.resume(c.id, '[Tu persona aprobó «Algo» y ya lo hice. Resultado:] Hecho.', 'approval', false)
    await until(() => idle(app, c.id) && requests.length >= 2)
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.goal, undefined)
    assert.equal(p.done.length, 1)
  } finally {
    restore()
    app.db.close()
  }
})

test('3: an ask that is withdrawn (her Stop) leaves the progress: a finished task stays finished and the next run starts from nothing', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const started: { conversationId: string; taskProgress?: unknown }[] = []
  const off = bus.subscribe((e: any) => e.type === 'run.started' && e.conversationId === c.id && started.push(e))
  try {
    script = (req) => (!req.messages.some((m) => m.role === 'tool') && lastUserOf(req).startsWith('Recuerda') ? { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] } : { text: 'Hecho' })
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id))
    assert.deepEqual(app.conversations.get(c.id).taskProgress!.pending.map((p) => readPending(p).kind), ['approval'])

    app.approvals.expire(app.approvals.list('pending')[0]!.id, 'stop')
    await until(() => app.conversations.get(c.id).taskProgress!.pending.length === 0)
    const settled = app.conversations.get(c.id).taskProgress!
    assert.equal(settled.status, 'done', 'no turn follows a withdrawn ask: nothing is left open')
    assert.equal(settled.goal, 'Recuerda que mi perra se llama Lupe')

    // The next message starts a run that has nothing to do with it: its first picture of the progress is empty.
    started.length = 0
    requests.length = 0
    app.runtime.send(c.id, { text: 'Otra cosa distinta', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 1)
    assert.equal(started.length, 1)
    assert.equal(started[0]!.taskProgress, undefined)
    assert.doesNotMatch(lastUserOf(requests[0]!), /Progreso de la tarea/)
  } finally {
    off()
    app.db.close()
  }
})

/** Turn 1 asks her permission and ends; her answer is written to the database as Faro goes down; the new process recovers. */
async function decidedWhileDown(decision: 'approved' | 'denied') {
  const first = setup()
  first.app.db.setSetting('autonomy', 'ask')
  const dir = dirs.at(-1)!
  const c = first.app.conversations.create(first.agent.id)
  first.app.conversations.update(c.id, { tainted: true })
  script = (req) => (!req.messages.some((m) => m.role === 'tool') && lastUserOf(req).startsWith('Recuerda') ? { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] } : { text: 'Hecho' })
  first.app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
  await until(() => first.app.approvals.pendingCount() === 1 && idle(first.app, c.id))
  const id = first.app.approvals.list('pending')[0]!.id
  first.app.db.run('UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, step_state = ? WHERE id = ?', decision, 'desktop', new Date().toISOString(), decision === 'approved' ? 'queued' : 'asked', id)
  first.app.db.close()
  requests.length = 0
  const app = new App({ dataDir: dir, realMac: false })
  try {
    app.runtime.recover()
    await until(() => requests.length >= 1 && idle(app, c.id))
    return app.conversations.get(c.id).taskProgress!
  } finally {
    app.db.close()
  }
}

test('3: her yes written just before Faro went down settles the task when it comes back, and the task goes on', async () => {
  const p = await decidedWhileDown('approved')
  assert.ok(!p.pending.some((x) => readPending(x).kind === 'approval'), JSON.stringify(p.pending))
  assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe')
  assert.ok(p.done.some((x) => /Guardar en tu memoria/.test(x)), JSON.stringify(p.done))
  assert.equal(p.status, 'done')
})

test('3: her no written just before Faro went down settles the task when it comes back, and the task goes on', async () => {
  const p = await decidedWhileDown('denied')
  assert.ok(!p.pending.some((x) => readPending(x).kind === 'approval'), JSON.stringify(p.pending))
  assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe')
  assert.equal(p.status, 'done')
})

const asksHer = (p: { pending: string[] } | undefined) => !!p?.pending.some((x) => readPending(x).kind === 'approval')

/**
 * Turn 1 asks her permission and ends; a later message of hers, about something else, is being answered (the model
 * is slow) when she decides. `laterUsesATool`: that later turn works with a tool before it answers, so it has a task of
 * its own by then.
 */
async function decidedDuringLaterTurn(how: 'approve' | 'deny' | 'expire', laterUsesATool = false) {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  const slow = gate()
  const told: unknown[] = []
  const off = bus.subscribe((e: any) => e.type === 'task.progress' && e.conversationId === c.id && told.push(e.taskProgress))
  try {
    script = (req) => {
      const lastUser = lastUserOf(req)
      const fresh = req.messages.at(-1)!.role === 'user'
      if (lastUser.startsWith('Recuerda') && fresh) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] }
      if (lastUser.startsWith('Otra pregunta') && fresh) return laterUsesATool ? { hold: slow.p, calls: [{ name: 'task_list', args: {} }] } : { hold: slow.p, text: 'Respuesta B' }
      return { text: 'Hecho' }
    }
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id))
    assert.ok(asksHer(app.conversations.get(c.id).taskProgress), 'turn 1 lists the step as waiting for her')
    app.runtime.send(c.id, { text: 'Otra pregunta sin relación', source: 'mac' })
    await until(() => requests.some((r) => lastUserOf(r).startsWith('Otra pregunta')))
    const ask = app.approvals.list('pending')[0]!.id
    if (how === 'expire') app.approvals.expire(ask, 'system')
    else app.approvals.decide(ask, how, { by: 'desktop', strong: false })
    // At once, with the later turn still working: not only when it is over.
    if (!laterUsesATool) {
      told.length = 0
      await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 10000, 'the stored progress to stop listing the ask')
      assert.ok(app.runtime.isRunning(c.id), 'the later turn is still at work')
      // That run is on something else: what the app is told of it is not the settled task's.
      assert.equal(app.runtime.runningProgress()[c.id], undefined)
      assert.deepEqual(told, [])
    }
    slow.open()
    await until(() => idle(app, c.id))
    return app.conversations.get(c.id).taskProgress!
  } finally {
    off()
    slow.open()
    restore()
    app.db.close()
  }
}

test('3: she decides while a later, unrelated turn is running: the task that asked is settled and the follow-up goes on with it', async () => {
  const approved = await decidedDuringLaterTurn('approve')
  assert.ok(!asksHer(approved), JSON.stringify(approved.pending))
  assert.equal(approved.goal, 'Recuerda que mi perra se llama Lupe', 'the later message is not its goal')
  assert.ok(approved.done.some((x) => /Guardar en tu memoria/.test(x)), `the approved step counts as done: ${JSON.stringify(approved.done)}`)
  assert.ok(approved.steps >= 2)
  assert.equal(approved.status, 'done')
  for (const how of ['deny', 'expire'] as const) {
    const p = await decidedDuringLaterTurn(how)
    assert.ok(!asksHer(p), `${how}: ${JSON.stringify(p.pending)}`)
    assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe', how)
    assert.ok(!p.done.some((x) => /Guardar en tu memoria/.test(x)), `${how}: the step was not done`)
    assert.equal(p.status, 'done', how)
  }
})

test('3: she decides while a later turn runs that already has a task of its own: that task is left as it is', async () => {
  // A chat keeps one task: the one that asked gave way to this later one, so the step she approved is nobody's to count
  // here (a task that did not ask for it does not adopt it).
  for (const how of ['approve', 'deny'] as const) {
    const p = await decidedDuringLaterTurn(how, true)
    assert.ok(!asksHer(p), `${how}: ${JSON.stringify(p.pending)}`)
    assert.equal(p.goal, 'Otra pregunta sin relación', how)
    assert.deepEqual(p.done, ['Ver tareas programadas'], how)
  }
})

test('3: she decides while a later turn runs and then stops everything: the step does not run and nothing is left open waiting for it', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const slow = gate()
  try {
    script = (req) => {
      const lastUser = lastUserOf(req)
      const fresh = req.messages.at(-1)!.role === 'user'
      if (lastUser.startsWith('Recuerda') && fresh) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] }
      if (lastUser.startsWith('Otra pregunta') && fresh) return { hold: slow.p, text: 'Respuesta B' }
      return { text: 'Hecho' }
    }
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id))
    app.runtime.send(c.id, { text: 'Otra pregunta sin relación', source: 'mac' })
    await until(() => requests.some((r) => lastUserOf(r).startsWith('Otra pregunta')))
    app.approvals.decide(app.approvals.list('pending')[0]!.id, 'approve', { by: 'desktop', strong: false })
    await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 10000, 'the progress to stop listing the ask')
    app.runtime.stop(c.id)
    slow.open()
    await until(() => idle(app, c.id))
    const p = app.conversations.get(c.id).taskProgress!
    assert.ok(!asksHer(p))
    // «paused» would tell her it is her turn for something that is not coming: what she stopped is stopped.
    assert.notEqual(p.status, 'paused')
    assert.ok(!p.done.some((x) => /Guardar en tu memoria/.test(x)), 'the step she approved did not run')
  } finally {
    slow.open()
    app.db.close()
  }
})

/** Faro is paused when she decides: nothing runs (the step is told it did not), and nothing is left waiting for a turn that never comes. */
async function decidedWhilePaused(how: 'approve' | 'deny' | 'expire') {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  try {
    script = (req) => (lastUserOf(req).startsWith('Recuerda') && req.messages.at(-1)!.role === 'user' ? { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] } : { text: 'Hecho' })
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id))
    app.db.setSetting('paused', true)
    const ask = app.approvals.list('pending')[0]!.id
    if (how === 'expire') app.approvals.expire(ask, 'system')
    else app.approvals.decide(ask, how, { by: 'desktop', strong: false })
    await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 10000, 'the progress to stop listing the ask')
    await until(() => !app.runtime.running().length)
    const whilePaused = app.conversations.get(c.id).taskProgress!
    app.db.setSetting('paused', false)
    // She writes something else once Faro is back, text only.
    script = () => ({ text: 'Claro.' })
    app.runtime.send(c.id, { text: 'Otra cosa distinta', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 3)
    return { whilePaused, later: app.conversations.get(c.id).taskProgress! }
  } finally {
    app.db.setSetting('paused', false)
    app.db.close()
  }
}

test('3: she decides while Faro is paused: the task is not left open for a turn that never comes', async () => {
  for (const how of ['approve', 'deny', 'expire'] as const) {
    const r = await decidedWhilePaused(how)
    assert.ok(!asksHer(r.whilePaused), how)
    // «paused» means she is to say «sigue» (an interrupted task): not that something she decided is waiting to run.
    assert.equal(r.whilePaused.status, 'done', `${how}: while paused`)
    assert.equal(r.later.status, 'done', `${how}: after a later turn`)
    assert.equal(r.later.goal, 'Recuerda que mi perra se llama Lupe', how)
    assert.ok(!r.later.done.some((x) => /Guardar en tu memoria/.test(x)), `${how}: nothing ran`)
  }
})

test('3: she decides while the first turn still works and Faro is paused before it ends: the task ends done, not waiting for a turn that never comes', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  const slow = gate()
  try {
    script = (req) => {
      const tools = req.messages.filter((m) => m.role === 'tool').length
      if (!tools) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] }
      return tools === 1 ? { hold: slow.p, calls: [{ name: 'task_list', args: {} }] } : { text: 'Hecho' }
    }
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && requests.length >= 2)
    app.approvals.decide(app.approvals.list('pending')[0]!.id, 'approve', { by: 'desktop', strong: false })
    await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 10000, 'the progress to stop listing the ask')
    app.db.setSetting('paused', true)
    slow.open()
    await until(() => idle(app, c.id))
    const p = app.conversations.get(c.id).taskProgress!
    assert.ok(!asksHer(p))
    assert.equal(p.status, 'done')
    assert.ok(!p.done.some((x) => /Guardar en tu memoria/.test(x)), 'nothing ran while Faro was paused')
  } finally {
    app.db.setSetting('paused', false)
    slow.open()
    restore()
    app.db.close()
  }
})

test('3: two asks of one task decided one at a time, the first while a later turn runs: each settles its own step and the task goes on', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const slow = gate()
  try {
    script = (req) => {
      const lastUser = lastUserOf(req)
      const fresh = req.messages.at(-1)!.role === 'user'
      if (lastUser.startsWith('Recuerda') && fresh) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }, { name: 'memory_remember', args: { content: 'Su gato se llama Leo' } }] }
      if (lastUser.startsWith('Otra pregunta') && fresh) return { hold: slow.p, text: 'Respuesta B' }
      return { text: 'Hecho' }
    }
    app.runtime.send(c.id, { text: 'Recuerda mis dos mascotas', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 2 && idle(app, c.id))
    const titles = () => app.conversations.get(c.id).taskProgress!.pending.map((x) => readPending(x).title)
    assert.equal(titles().length, 2)
    app.runtime.send(c.id, { text: 'Otra pregunta sin relación', source: 'mac' })
    await until(() => requests.some((r) => lastUserOf(r).startsWith('Otra pregunta')))
    // In the order they were asked: a later one she approved first would wait for the earlier one to be decided.
    const asked = (what: string) => app.approvals.list('pending').find((a) => a.action.title.includes(what))!
    const [first, second] = [asked('Lupe'), asked('Leo')]
    app.approvals.decide(first.id, 'approve', { by: 'desktop', strong: false })
    await until(() => titles().length === 1, 5000, 'the first ask to leave the list')
    assert.equal(titles()[0], second.action.title, 'the other one still waits for her')
    slow.open()
    await until(() => idle(app, c.id))
    assert.equal(titles().length, 1, 'the other ask is still listed after the first one went on')
    // Now, with nothing running, the second one.
    app.approvals.decide(second.id, 'deny', { by: 'desktop', strong: false })
    await until(() => idle(app, c.id) && requests.length >= 5)
    const p = app.conversations.get(c.id).taskProgress!
    assert.ok(!asksHer(p), JSON.stringify(p.pending))
    assert.equal(p.goal, 'Recuerda mis dos mascotas')
    assert.equal(p.done.filter((x) => /Guardar en tu memoria/.test(x)).length, 1, `only the step she approved counts: ${JSON.stringify(p.done)}`)
    assert.equal(p.status, 'done')
  } finally {
    slow.open()
    app.db.close()
  }
})

/**
 * Turn 1 asks her permission twice (Lupe, Leo) in one task and ends: both are listed as waiting for her. `followUpTool`:
 * the turns that take her decisions in work with a tool before they answer, as a real follow-up often does.
 */
async function askedTwice(followUpTool: boolean) {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const restoreList = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  script = (req) => {
    const fresh = req.messages.at(-1)!.role === 'user'
    if (fresh && lastUserOf(req).startsWith('Recuerda')) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }, { name: 'memory_remember', args: { content: 'Su gato se llama Leo' } }] }
    return fresh && followUpTool ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'Hecho' }
  }
  app.runtime.send(c.id, { text: 'Recuerda mis dos mascotas', source: 'mac' })
  await until(() => app.approvals.pendingCount() === 2 && idle(app, c.id), 15000, 'turn 1 to list both asks')
  const asked = (what: string) => app.approvals.list('pending').find((a) => a.action.title.includes(what))!.id
  return { app, c, lupe: asked('Lupe'), leo: asked('Leo'), restoreList }
}

/** What the task that asked twice is left as once both decisions were taken in: both steps accounted for, whatever the order. */
function assertBothSettled(p: { goal?: string; status: string; done: string[]; pending: string[] }, approved: number, what: string) {
  assert.equal(p.goal, 'Recuerda mis dos mascotas', `${what}: the goal stays hers`)
  assert.ok(!asksHer(p), `${what}: ${JSON.stringify(p.pending)}`)
  assert.equal(p.done.filter((x) => /Guardar en tu memoria/.test(x)).length, approved, `${what}: every step she approved counts: ${JSON.stringify(p.done)}`)
  assert.equal(p.status, 'done', what)
}

test('3: she decides the second ask of a task while the step she approved first is still running: it is settled in that task, and the task ends done with both steps', async () => {
  const cases: ['approve' | 'deny' | 'expire', boolean][] = [['approve', false], ['approve', true], ['deny', true], ['expire', true]]
  for (const [second, followUpTool] of cases) {
    const { app, c, lupe, leo, restoreList } = await askedTwice(followUpTool)
    const first = gate()
    let runs = 0
    const restore = patchCoreTool('memory_remember', async () => {
      if (++runs === 1) await first.p
      return { content: 'Guardado.', effect: 'observed' as const }
    })
    const what = `${second}${followUpTool ? ', follow-ups with a tool' : ''}`
    try {
      app.approvals.decide(lupe, 'approve', { by: 'desktop', strong: false })
      await until(() => runs === 1, 15000, 'the first approved step to start')
      if (second === 'expire') app.approvals.expire(leo, 'system')
      else app.approvals.decide(leo, second, { by: 'desktop', strong: false })
      await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 15000, 'the second ask to leave the list')
      assert.ok(app.runtime.isRunning(c.id), `${what}: the first step is still running`)
      first.open()
      await until(() => idle(app, c.id), 15000)
      const p = app.conversations.get(c.id).taskProgress!
      assertBothSettled(p, second === 'approve' ? 2 : 1, what)
      // A follow-up that works with a tool added its step to this task, not to a task of its own.
      if (followUpTool) assert.ok(p.done.includes('Ver tareas programadas'), `${what}: ${JSON.stringify(p.done)}`)
    } finally {
      first.open()
      restore()
      restoreList()
      app.db.close()
    }
  }
})

test('3: she decides the second ask while the turn that follows the first one is still starting (it has no progress of its own yet): nothing of it is lost either', async () => {
  for (const second of ['approve', 'deny'] as const) {
    const { app, c, lupe, leo, restoreList } = await askedTwice(true)
    const starting = gate()
    let holding = false
    let entered = false
    const recall = app.memory.recall.bind(app.memory)
    ;(app.memory as any).recall = async (...args: Parameters<typeof recall>) => {
      // Only the first turn after her yes waits here, before it has a progress of its own: the other card is decided meanwhile.
      if (holding) {
        holding = false
        entered = true
        await starting.p
      }
      return recall(...args)
    }
    try {
      holding = true
      app.approvals.decide(lupe, 'approve', { by: 'desktop', strong: false })
      await until(() => entered, 15000, 'the turn after her yes to start')
      app.approvals.decide(leo, second, { by: 'desktop', strong: false })
      await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 15000, 'the second ask to leave the list')
      starting.open()
      await until(() => idle(app, c.id), 15000)
      assertBothSettled(app.conversations.get(c.id).taskProgress!, second === 'approve' ? 2 : 1, second)
    } finally {
      starting.open()
      restoreList()
      app.db.close()
    }
  }
})

test('3: she decides an ask of a stopped task while the turn her «sigue» started is still thinking: that turn leaves the task open for the one that takes her decision in', async () => {
  for (const how of ['approve', 'deny'] as const) {
    const { app, agent } = setup()
    app.db.setSetting('autonomy', 'ask')
    const c = app.conversations.create(agent.id)
    app.conversations.update(c.id, { tainted: true })
    const thinking = gate()
    try {
      script = (req) => {
        const fresh = req.messages.at(-1)!.role === 'user'
        if (fresh && lastUserOf(req).startsWith('Recuerda')) return { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] }
        return fresh && lastUserOf(req).startsWith('sigue') ? { hold: thinking.p, text: 'Seguimos.' } : { text: 'Hecho' }
      }
      app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
      await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id), 15000, 'turn 1 to list the ask')
      // The task is stopped, with the ask still listed.
      app.conversations.setTaskProgress(c.id, { ...app.conversations.get(c.id).taskProgress!, status: 'stopped' })
      requests.length = 0
      app.runtime.send(c.id, { text: 'sigue', source: 'mac' })
      await until(() => requests.length === 1, 15000, 'her «sigue» to be read by the model')
      app.approvals.decide(app.approvals.list('pending')[0]!.id, how, { by: 'desktop', strong: false })
      await until(() => !asksHer(app.conversations.get(c.id).taskProgress), 15000, 'the ask to leave the list')
      thinking.open()
      await until(() => idle(app, c.id), 15000)
      const p = app.conversations.get(c.id).taskProgress!
      assert.equal(p.goal, 'Recuerda que mi perra se llama Lupe', how)
      assert.ok(!asksHer(p), `${how}: ${JSON.stringify(p.pending)}`)
      assert.equal(p.done.filter((x) => /Guardar en tu memoria/.test(x)).length, how === 'approve' ? 1 : 0, `${how}: ${JSON.stringify(p.done)}`)
      assert.equal(p.status, 'done', how)
    } finally {
      thinking.open()
      app.db.close()
    }
  }
})

/** Turn 1 asks twice and ends; her answers to both are written to the database as Faro goes down; the new process recovers. */
async function bothDecidedWhileDown(decisions: ('approved' | 'denied')[], followUpTool: boolean) {
  const first = await askedTwice(followUpTool)
  const dir = dirs.at(-1)!
  const ids = [first.lupe, first.leo]
  decisions.forEach((d, i) => first.app.db.run('UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, step_state = ? WHERE id = ?', d, 'desktop', new Date().toISOString(), d === 'approved' ? 'queued' : 'asked', ids[i]))
  first.restoreList()
  first.app.db.close()
  requests.length = 0
  const app = new App({ dataDir: dir, realMac: false })
  const restoreList = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  const restore = patchCoreTool('memory_remember', async () => ({ content: 'Guardado.', effect: 'observed' as const }))
  try {
    app.runtime.recover()
    await until(() => requests.length >= 1 && idle(app, first.c.id), 15000)
    return app.conversations.get(first.c.id).taskProgress!
  } finally {
    restore()
    restoreList()
    app.db.close()
  }
}

test('3: her answers to both asks written before Faro went down settle into their task when it comes back, whichever she approved', async () => {
  const cases: [('approved' | 'denied')[], boolean][] = [
    [['approved', 'approved'], false],
    [['approved', 'denied'], true],
    [['denied', 'approved'], false],
    [['denied', 'approved'], true],
    [['denied', 'denied'], true],
  ]
  for (const [decisions, followUpTool] of cases) {
    assertBothSettled(await bothDecidedWhileDown(decisions, followUpTool), decisions.filter((d) => d === 'approved').length, `${decisions.join(' + ')}${followUpTool ? ', follow-ups with a tool' : ''}`)
  }
})

test('3: while the step she approved runs it is Faro at work, not her turn: nothing is listed for her, and the task goes on with the turn that follows and ends done', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let started = false
  const restore = patchCoreTool('memory_remember', async () => {
    started = true
    await held
    return { content: 'Guardado.', effect: 'observed' as const }
  })
  const begun: (string | undefined)[] = []
  const off = bus.subscribe((e: any) => e.type === 'run.started' && e.conversationId === c.id && begun.push(e.taskProgress?.status))
  try {
    script = (req) => (lastUserOf(req).startsWith('Recuerda') && req.messages.at(-1)!.role === 'user' ? { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] } : { text: 'Hecho' })
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id))
    begun.length = 0
    app.approvals.decide(app.approvals.list('pending')[0]!.id, 'approve', { by: 'desktop', strong: false })
    await until(() => started)
    assert.ok(app.runtime.isRunning(c.id), 'the approved step is running')
    // What the app is told of the run is that the task is running (the Bitácora lists a run only then, and the sheet of
    // sessions says «En marcha»), though the task is stored as open for the turn that follows; it lists nothing for her.
    assert.deepEqual(begun, ['running'])
    assert.equal(app.runtime.runningProgress()[c.id]?.status, 'running')
    assert.ok(!asksHer(app.conversations.get(c.id).taskProgress))
    release()
    await until(() => idle(app, c.id))
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.status, 'done')
    assert.ok(p.done.some((x) => /Guardar en tu memoria/.test(x)))
  } finally {
    off()
    release()
    restore()
    app.db.close()
  }
})

test('3: a run that goes on with a stopped task and writes nothing of its own ends with that task as it was stored, never as running', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask')
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const finished: { status?: string }[] = []
  const off = bus.subscribe((e: any) => e.type === 'run.finished' && e.conversationId === c.id && finished.push(e.taskProgress ?? {}))
  try {
    script = (req) => (lastUserOf(req).startsWith('Recuerda') && req.messages.at(-1)!.role === 'user' ? { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] } : { text: 'Hecho' })
    app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
    await until(() => app.approvals.pendingCount() === 1 && idle(app, c.id))
    // The task was stopped (not done) with the ask still listed; Faro is paused when she decides: the run it starts runs nothing.
    app.conversations.setTaskProgress(c.id, { ...app.conversations.get(c.id).taskProgress!, status: 'stopped' })
    app.db.setSetting('paused', true)
    finished.length = 0
    app.approvals.decide(app.approvals.list('pending')[0]!.id, 'approve', { by: 'desktop', strong: false })
    await until(() => finished.length === 1)
    assert.equal(finished[0]!.status, 'stopped')
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.status, 'stopped')
    assert.ok(!asksHer(p))
  } finally {
    app.db.setSetting('paused', false)
    off()
    app.db.close()
  }
})

// ── 4 · her language, and no list of words to resume ─────────────────────────────────────────────────────────

test('4: what she reads of a step waiting to be checked carries no Spanish label when Faro is in English', async () => {
  const { app, agent } = setup()
  setLanguage('en')
  const c = app.conversations.create(agent.id)
  const restore = patchCoreTool('notify_user', async () => ({ content: 'Sent but unconfirmed.', outcome: 'unverified' as const, effect: 'unknown' as const }))
  try {
    script = (_req, idx) => (idx === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Status', body: 'Hello' } }] } : { text: 'Done.' })
    app.runtime.send(c.id, { text: 'Check my tasks and let me know', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 2)
    const p = app.conversations.get(c.id).taskProgress!
    assert.deepEqual(p.pending.map(readPending), [{ kind: 'verify', title: 'Notify: Status' }])
    assert.doesNotMatch(JSON.stringify(p), /Verificar|Esperando|Comprobar|Retomar/)
    // The model reads it in Spanish, as everything it reads.
    assert.match(formatTaskProgressIndex(p), /Pendiente: Verificar: Notify: Status/)
  } finally {
    restore()
    setLanguage('auto')
    app.db.close()
  }
})

type OpenStatus = 'paused' | 'stopped' | 'failed' | 'done'

/** Each text typed in a chat of its own whose task is left open in `status`: what is left of that task after she typed it. */
async function typedEach(cases: [text: string, status?: OpenStatus][]) {
  const { app, agent } = setup()
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  try {
    script = (req) => (req.messages.filter((m) => m.role === 'tool').length ? { text: 'ok' } : { calls: [{ name: 'task_list', args: {} }] })
    const out = []
    for (const [text, status = 'paused'] of cases) {
      const c = app.conversations.create(agent.id)
      app.conversations.setTaskProgress(c.id, { status, goal: 'Long task from before', done: ['Step A'], pending: [pendingItem('resume', 'Step B')], steps: 3, round: 1, updatedAt: new Date().toISOString() })
      requests.length = 0
      app.runtime.send(c.id, { text, source: 'mac' })
      await until(() => idle(app, c.id) && requests.length >= 2)
      const p = app.conversations.get(c.id).taskProgress!
      out.push({ text, status, goal: p.goal, done: p.done, steps: p.steps, ended: p.status, told: lastUserOf(requests[0]!) })
    }
    return out
  } finally {
    restore()
    app.db.close()
  }
}

test('4: a message of hers of up to three words goes on with the open task, in any language: same goal, done list and step count', async () => {
  const texts = ['sigue', 'continúa', 'go on', 'dale', 'ok', 'ok, sigue', 'continúa por favor', 'Weiter', '继续', 'продолжай', '続けて', '👍']
  const cases: [string, OpenStatus][] = [...texts.map((t) => [t, 'paused'] as [string, OpenStatus]), ['sigue', 'stopped'], ['go on', 'failed']]
  for (const r of await typedEach(cases)) {
    const what = `«${r.text}» after a task ${r.status}`
    assert.equal(r.goal, 'Long task from before', what)
    assert.deepEqual(r.done, ['Step A', 'Ver tareas programadas'], what)
    assert.equal(r.steps, 4, what)
    assert.equal(r.ended, 'done', what)
    // The model reads where the task stands, now as the task this turn goes on with.
    assert.match(r.told, /Progreso de la tarea \(estado: running[\s\S]*Objetivo: Long task from before[\s\S]*Pendiente: Retomar: Step B/, what)
  }
})

test('4: a longer message of hers starts a task of its own, and the model still reads the open one as a fact', async () => {
  const texts = ['ahora revisa también el correo de ayer', 'continúa con lo que sigue', "now also check yesterday's email", '现在也检查一下昨天的邮件并回复他们', '今日の予定も確認してください']
  for (const r of await typedEach(texts.map((t) => [t]))) {
    assert.equal(r.goal, r.text, r.text)
    assert.deepEqual(r.done, ['Ver tareas programadas'], r.text)
    assert.equal(r.steps, 1, r.text)
    assert.match(r.told, /Progreso de la tarea \(estado: paused[\s\S]*Objetivo: Long task from before[\s\S]*Pendiente: Retomar: Step B/, r.text)
  }
})

test('4: a task that is done is never gone on with, however short her message', async () => {
  for (const r of await typedEach([['sigue', 'done'], ['go on', 'done'], ['ok', 'done']])) {
    assert.equal(r.goal, r.text)
    assert.deepEqual(r.done, ['Ver tareas programadas'])
    assert.equal(r.steps, 1)
    assert.doesNotMatch(r.told, /Progreso de la tarea/)
  }
})

test('4: nothing of hers to go by (no words at all) starts nothing and goes on with nothing', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  try {
    const before = { status: 'stopped' as const, goal: 'Long task from before', done: ['Step A'], pending: [pendingItem('resume', 'Step B')], steps: 3, round: 1, updatedAt: '2026-11-23T10:00:00.000Z' }
    app.conversations.setTaskProgress(c.id, before)
    script = () => ({ text: 'Dime.' })
    const picture = app.conversations.saveImage(Buffer.from('png'), 'image/png')
    app.runtime.send(c.id, { text: '', images: [picture], source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 1)
    // A text-only turn that did not go on with the task leaves the stored progress as it was.
    assert.deepEqual(app.conversations.get(c.id).taskProgress, before)
  } finally {
    app.db.close()
  }
})

test('4: a few words of hers answered in words alone (a question, a nod) leave the open task as it was, and her «sigue» after them still goes on with that very task', async () => {
  for (const status of ['stopped', 'paused', 'failed'] as const) {
    const { app, agent } = setup()
    const c = app.conversations.create(agent.id)
    const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
    try {
      const before = { status, goal: 'Revisa todas mis tareas a fondo', done: ['Paso A', 'Paso B'], pending: [pendingItem('resume', 'Paso C')], lastVerified: 'Paso B', steps: 20, round: 3, updatedAt: '2026-11-23T10:00:00.000Z' }
      app.conversations.setTaskProgress(c.id, before)
      script = () => ({ text: 'Faltan unos pasos.' })
      for (const text of ['¿cuánto falta?', 'ok', "what's left?"]) {
        requests.length = 0
        app.runtime.send(c.id, { text, source: 'mac' })
        await until(() => idle(app, c.id) && requests.length >= 1, 15000)
        assert.deepEqual({ ...app.conversations.get(c.id).taskProgress!, updatedAt: before.updatedAt }, before, `«${text}» after a task ${status}`)
      }
      // Now her «sigue», which does work: it is the same task that goes on, as Faro invited her to.
      script = (req) => (req.messages.filter((m) => m.role === 'tool').length ? { text: 'Seguí.' } : { calls: [{ name: 'task_list', args: {} }] })
      requests.length = 0
      app.runtime.send(c.id, { text: 'sigue', source: 'mac' })
      await until(() => idle(app, c.id) && requests.length >= 2, 15000)
      const p = app.conversations.get(c.id).taskProgress!
      assert.equal(p.goal, before.goal, status)
      assert.deepEqual(p.done, ['Paso A', 'Paso B', 'Ver tareas programadas'], status)
      assert.equal(p.steps, 21, status)
      assert.equal(p.status, 'done', status)
      // Told once per window: the first of her few words already put it in what the model reads.
      assert.equal(requests[0]!.messages.filter((m) => m.role === 'user' && /Progreso de la tarea[\s\S]*Objetivo: Revisa todas mis tareas a fondo/.test(m.content)).length, 1, `the model reads the task her «sigue» goes on with (${status})`)
    } finally {
      restore()
      app.db.close()
    }
  }
})

test('4: what Faro itself continues (a hidden «sigue», a result, a decision) ends the task with its answer even when that is words alone', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  try {
    app.conversations.setTaskProgress(c.id, { status: 'stopped', goal: 'Long task from before', done: ['Step A'], pending: [pendingItem('check', 'Step B')], steps: 3, round: 1, updatedAt: new Date().toISOString() })
    script = () => ({ text: 'Ya estaba todo hecho.' })
    app.runtime.resume(c.id, '(Faro: sigue donde lo dejaste.)', 'continue', false)
    await until(() => idle(app, c.id) && requests.length >= 1, 15000)
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.status, 'done')
    assert.equal(p.goal, 'Long task from before')
    assert.equal(p.steps, 3)
  } finally {
    app.db.close()
  }
})

test('4: Faro invites her to say «sigue» when a long task stops at its ceiling, and her «sigue» goes on with that very task', async () => {
  const { app, agent } = setup()
  app.db.setSetting('turn.maxSteps', 4)
  const c = app.conversations.create(agent.id)
  const restore = patchCoreTool('notify_user', async () => ({ content: 'Aviso enviado.' }))
  try {
    let n = 0
    script = (req) => {
      const fresh = req.messages.at(-1)!.role === 'user'
      // Her «sigue» is answered after one more step; the long task before it never ends by itself.
      if (lastUserOf(req).startsWith('sigue')) return fresh ? { calls: [{ name: 'notify_user', args: { title: `Paso ${++n}`, body: 'x' } }] } : { text: 'Seguí y terminé.' }
      return { calls: [{ name: 'notify_user', args: { title: `Paso ${++n}`, body: 'x' } }] }
    }
    app.runtime.send(c.id, { text: 'Revisa todo a fondo', source: 'mac' })
    await until(() => idle(app, c.id), 15000)
    const stopped = app.conversations.get(c.id).taskProgress!
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.steps, 12)
    const invitation = app.conversations.messages(c.id).filter((m) => m.role === 'assistant').at(-1)!.content
    assert.match(invitation, /«sigue»/)

    app.runtime.send(c.id, { text: 'sigue', source: 'mac' })
    await until(() => idle(app, c.id))
    assert.equal(n, 13, 'one more step ran')
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.goal, 'Revisa todo a fondo', 'her «sigue» is not the goal')
    assert.equal(p.steps, 13, 'the steps of the rounds before are still counted')
    assert.equal(p.status, 'done')
    assert.deepEqual(p.done, [...stopped.done.slice(1), 'Avisar: Paso 13'], 'what was done goes on, newest last')
  } finally {
    restore()
    app.db.close()
  }
})

test('4: a turn that Faro itself continues (a hidden «sigue», a new round) resumes the open task whatever the words', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  try {
    app.conversations.setTaskProgress(c.id, { status: 'stopped', goal: 'Long task from before', done: ['Step A'], pending: [pendingItem('check', 'Step B')], steps: 3, round: 1, updatedAt: new Date().toISOString() })
    script = (req) => (req.messages.filter((m) => m.role === 'tool').length ? { text: 'ok' } : { calls: [{ name: 'task_list', args: {} }] })
    app.runtime.resume(c.id, '(Faro: sigue donde lo dejaste.)', 'continue', false)
    await until(() => idle(app, c.id) && requests.length >= 2)
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.goal, 'Long task from before')
    assert.deepEqual(p.done.slice(0, 1), ['Step A'])
    assert.equal(p.done.length, 2)
    assert.equal(p.status, 'done')
  } finally {
    restore()
    app.db.close()
  }
})

test('4: the next round of a long task goes on with its progress, goal and steps kept', async () => {
  const { app, agent } = setup()
  app.db.setSetting('turn.maxSteps', 4)
  const c = app.conversations.create(agent.id)
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  try {
    let model = 0
    script = () => (++model <= 4 ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'Listo, terminé.' })
    app.runtime.send(c.id, { text: 'Revisa mis tareas a fondo', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 5)
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.goal, 'Revisa mis tareas a fondo', 'the second round did not take its own «sigue» for a goal')
    assert.equal(p.steps, 4, 'the steps of the first round are still counted')
    assert.equal(p.round, 2)
    assert.equal(p.status, 'done')
  } finally {
    restore()
    app.db.close()
  }
})

// ── 5 · incognito ───────────────────────────────────────────────────────────────────────────────────────────

test('5: an incognito chat ships neither its goal nor its step titles in the sessions list', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id, 'chat', '', true)
  const restore = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  try {
    script = (_req, idx) => (idx === 1 ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'ok' })
    app.runtime.send(c.id, { text: 'Busca información privada sobre mi diagnóstico de prueba y guárdala en secreto', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 2)
    const row = app.conversations.list(agent.id).find((x) => x.id === c.id)!
    assert.equal(row.title, '')
    assert.equal(row.lastMessage, undefined)
    assert.equal(row.taskProgress?.goal, undefined)
    assert.deepEqual(row.taskProgress?.done, [])
    assert.deepEqual(row.taskProgress?.pending, [])
    assert.equal(row.taskProgress?.currentStep, undefined)
    assert.doesNotMatch(JSON.stringify(row), /diagnóstico|Ver tareas/)
    // The state of the task (that it is paused, how many steps) is still there for her screen.
    assert.equal(row.taskProgress?.status, 'done')
    assert.equal(row.taskProgress?.steps, 1)
    // The chat itself, open on her screen, still has its own.
    assert.ok(app.conversations.get(c.id).taskProgress?.goal?.includes('diagnóstico'))
  } finally {
    restore()
    app.db.close()
  }
})

// ── 6 · «verified» ──────────────────────────────────────────────────────────────────────────────────────────

test('6: a step that merely returned without error is done, not verified; one that showed an effect is both', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const restoreNotify = patchCoreTool('notify_user', async () => ({ content: 'Aviso enviado.' }))
  const restoreList = patchCoreTool('task_list', async () => ({ content: 'ok', effect: 'observed' as const }))
  try {
    script = (_req, idx) => (idx === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Hola', body: 'Aviso' } }] } : idx === 2 ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'Hecho' })
    app.runtime.send(c.id, { text: 'avísame y mira mis tareas', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 3)
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.done.length, 2)
    assert.match(p.done[0]!, /Hola/)
    assert.match(p.lastVerified ?? '', /tareas programadas/i, 'only the step that showed an effect is the last one verified')
    assert.doesNotMatch(p.lastVerified ?? '', /Hola/)
  } finally {
    restoreNotify()
    restoreList()
    app.db.close()
  }
})

test('6: with no step that showed an effect, nothing is said to be verified', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const restore = patchCoreTool('notify_user', async () => ({ content: 'Aviso enviado.' }))
  try {
    script = (_req, idx) => (idx === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Hola', body: 'Aviso' } }] } : { text: 'Hecho' })
    app.runtime.send(c.id, { text: 'avísame', source: 'mac' })
    await until(() => idle(app, c.id) && requests.length >= 2)
    const p = app.conversations.get(c.id).taskProgress!
    assert.equal(p.done.length, 1)
    assert.equal(p.lastVerified, undefined)
    assert.doesNotMatch(formatTaskProgressIndex(p), /verificado/)
  } finally {
    restore()
    app.db.close()
  }
})

// ── 7 · live steering: reads finish, side effects wait ───────────────────────────────────────────────────────

test('7: when she writes mid-turn the reads of the batch finish and the steps with a side effect wait for her message', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  const executed: string[] = []
  let lists = 0
  const restoreList = patchCoreTool('task_list', async () => {
    executed.push('task_list')
    if (++lists === 1) await hold.p
    return { content: 'Lista de tareas leída.' }
  })
  const restoreCancel = patchCoreTool('task_cancel', async () => {
    executed.push('task_cancel')
    return { content: 'Cancelada.' }
  })
  try {
    script = (req) => {
      if (req.messages.some((m) => m.role === 'user' && m.content.includes('usa Chrome'))) return { text: 'Entendido, cambio a Chrome ahora.' }
      return { calls: [{ name: 'task_list', args: {} }, { name: 'task_cancel', args: { id: 'tsk_a' } }, { name: 'task_list', args: {} }, { name: 'task_cancel', args: { id: 'tsk_b' } }] }
    }
    app.runtime.send(c.id, { text: 'Haz la tanda larga', source: 'mac' })
    await until(() => executed.length === 1)
    assert.equal(app.runtime.send(c.id, { text: 'usa Chrome', source: 'mac' }).queued, true)
    hold.open()
    await until(() => idle(app, c.id))

    assert.deepEqual(executed, ['task_list', 'task_list'], 'both reads ran; neither cancel did')
    assert.equal(requests.length, 2, 'the model reads her message on its next step')
    assertPaired(requests[1]!.messages)
    const results = requests[1]!.messages.filter((m) => m.role === 'tool').map((m) => m.content)
    assert.equal(results.length, 4)
    assert.match(results[0]!, /Lista de tareas leída/)
    assert.match(results[1]!, /No ejecutado/)
    assert.match(results[2]!, /Lista de tareas leída/)
    assert.match(results[3]!, /No ejecutado/)
    // Her message is read after every result of the batch.
    const lastUser = requests[1]!.messages.filter((m) => m.role === 'user').at(-1)!
    assert.ok(lastUser.content.startsWith('usa Chrome'))
    assert.equal(requests[1]!.messages[requests[1]!.messages.indexOf(lastUser) - 1]!.role, 'tool')
    assert.equal(app.conversations.messages(c.id).at(-1)!.content, 'Entendido, cambio a Chrome ahora.')
  } finally {
    hold.open()
    restoreList()
    restoreCancel()
    app.db.close()
  }
})

test('7: a short «gracias» does not cancel a batch of reads', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  let lists = 0
  const restoreList = patchCoreTool('task_list', async () => {
    if (++lists === 1) await hold.p
    return { content: 'Lista leída.' }
  })
  try {
    script = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: 'De nada.' } : { calls: [{ name: 'task_list', args: {} }, { name: 'task_list', args: {} }, { name: 'task_list', args: {} }] })
    app.runtime.send(c.id, { text: 'Revisa mis tareas', source: 'mac' })
    await until(() => lists === 1)
    app.runtime.send(c.id, { text: 'gracias', source: 'mac' })
    hold.open()
    await until(() => idle(app, c.id))
    assert.equal(lists, 3, 'every read of the batch finished')
    const results = requests[1]!.messages.filter((m) => m.role === 'tool').map((m) => m.content)
    assert.deepEqual(results, ['Lista leída.', 'Lista leída.', 'Lista leída.'])
  } finally {
    hold.open()
    restoreList()
    app.db.close()
  }
})

test('7: the first call of a step with a side effect is held back before it runs when her message arrived while the model was thinking', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const holdModel = gate()
  const executed: string[] = []
  const restoreCancel = patchCoreTool('task_cancel', async () => {
    executed.push('task_cancel')
    return { content: 'Cancelada.' }
  })
  const restoreList = patchCoreTool('task_list', async () => {
    executed.push('task_list')
    return { content: 'Leída.' }
  })
  try {
    script = (_req, idx) => (idx === 1 ? { hold: holdModel.p, calls: [{ name: 'task_cancel', args: { id: 'tsk_a' } }] } : idx === 2 ? { text: 'Pivoto directo.' } : { text: 'x' })
    app.runtime.send(c.id, { text: 'Empieza', source: 'mac' })
    await until(() => requests.length === 1)
    app.runtime.send(c.id, { text: 'haz esto ahora', source: 'iphone' })
    holdModel.open()
    await until(() => idle(app, c.id))
    assert.deepEqual(executed, [])
    assertPaired(requests[1]!.messages)
    assert.ok(requests[1]!.messages.some((m) => m.role === 'user' && m.content.startsWith('haz esto ahora')))

    // The same moment with a read: it runs, her message is read after it.
    const d = app.conversations.create(agent.id)
    const hold2 = gate()
    requests.length = 0
    script = (_req, idx) => (idx === 1 ? { hold: hold2.p, calls: [{ name: 'task_list', args: {} }] } : { text: 'Leído y pivoto.' })
    app.runtime.send(d.id, { text: 'Empieza', source: 'mac' })
    await until(() => requests.length === 1)
    app.runtime.send(d.id, { text: 'haz esto ahora', source: 'iphone' })
    hold2.open()
    await until(() => idle(app, d.id))
    assert.deepEqual(executed, ['task_list'])
    assertPaired(requests[1]!.messages)
  } finally {
    restoreCancel()
    restoreList()
    app.db.close()
  }
})

test('7: what decides is what the call does, not its group: a status read runs while her message waits', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const holdModel = gate()
  const executed: string[] = []
  const directory = selfTools.find((t) => t.name === 'faro_status')!
  const original = directory.run
  ;(directory as any).run = async () => {
    executed.push('faro_status')
    return { content: 'Todo en calma.' }
  }
  try {
    script = (_req, idx) => (idx === 1 ? { hold: holdModel.p, calls: [{ name: 'faro_status', args: {} }] } : { text: 'Visto.' })
    app.runtime.send(c.id, { text: 'Empieza', source: 'mac' })
    await until(() => requests.length === 1)
    app.runtime.send(c.id, { text: 'una cosa más', source: 'iphone' })
    holdModel.open()
    await until(() => idle(app, c.id) && requests.length >= 2)
    assert.deepEqual(executed, ['faro_status'], 'the read ran')
    assertPaired(requests[1]!.messages)
    assert.deepEqual(requests[1]!.messages.filter((m) => m.role === 'tool').map((m) => m.content), ['Todo en calma.'])
    // Her message is read right after it, not instead of it.
    assert.ok(requests[1]!.messages.filter((m) => m.role === 'user').at(-1)!.content.startsWith('una cosa más'))
  } finally {
    ;(directory as any).run = original
    app.db.close()
  }
})
