import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Fetcher } from '../../src/services/link-preview.ts'

/*
 * An app for testing what the visual tools do (show_chart, show_slides, show_image): a data folder and a work folder of
 * their own, a main agent and a chat, and a web that is a table of pages (nothing real is asked). Every folder it makes
 * is removed by `cleanupVisualApps()`.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../../src/app.ts')
const { toolsFor } = await import('../../src/tools/registry.ts')
const { LinkPreviews } = await import('../../src/services/link-preview.ts')

export interface Served {
  status?: number
  type?: string
  body: Buffer | string
  /** Where the request ends after its redirects. */
  final?: string
}

const cleanups: (() => void)[] = []
export function cleanupVisualApps() {
  for (const f of cleanups.splice(0)) f()
}

export function visualApp(pages: Record<string, Served> = {}, o: { fetch?: Fetcher } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-visual-'))
  const previousWork = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(dir, 'Trabajo')
  const app = new App({ dataDir: join(dir, 'datos') })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const calls: string[] = []
  const web: Fetcher =
    o.fetch ??
    (async (url, _init, maxBytes) => {
      calls.push(url)
      const page = pages[url]
      if (!page) throw new Error(`ENOTFOUND ${url}`)
      const bytes = Buffer.isBuffer(page.body) ? page.body : Buffer.from(page.body)
      return { res: new Response(null, { status: page.status ?? 200, headers: { 'content-type': page.type ?? 'text/html; charset=utf-8' } }), bytes: bytes.subarray(0, maxBytes), url: page.final ?? url }
    })
  ;(app as any).previews = new LinkPreviews(join(dir, 'datos', 'previews'), { fetch: web })
  const chat = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: chat.id, runId: `run_${Math.random().toString(36).slice(2, 8)}`, signal: new AbortController().signal, depth: 0, tainted: false }
  const work = join(dir, 'Trabajo', agent.id)
  mkdirSync(work, { recursive: true })
  cleanups.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
    if (previousWork === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = previousWork
  })
  const tool = (name: string) => toolsFor(app, agent).find((t) => t.name === name)!
  /** A step the agent took in this chat (the browser or a Mac app used: what a screen source needs). */
  const used = (toolName: string, content = 'hecho') => app.conversations.add(chat.id, { role: 'tool', content, toolCallId: `call_${toolName}_${Math.random().toString(36).slice(2, 8)}`, toolName, source: 'tool' })
  return { app, agent, chat, ctx, tool, used, work, dir, calls }
}
