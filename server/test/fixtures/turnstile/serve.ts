import { createServer, type Server } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'

/*
 * The fixture's own local server: two loopback origins, so an iframe from the second one is genuinely cross-origin
 * (the same shape as challenges.cloudflare.com inside a page: an OOPIF in Chromium). Nothing here touches the network;
 * the real provider is only contacted by the opt-in live test or by a human on the documented manual run.
 */

export interface ServedFixture {
  /** Parent page origin (a gated/ordinary site). */
  origin: string
  /** Second loopback origin for the challenge iframe: cross-origin by construction. */
  frameOrigin: string
  close(): Promise<void>
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ts': 'text/plain; charset=utf-8', '.json': 'application/json' }

function handler(root: string, frameOrigin: () => string) {
  return (req: any, res: any) => {
    try {
      const path = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
      const file = normalize(join(root, path))
      if (file !== root && !file.startsWith(root + sep)) throw new Error('outside')
      if (!statSync(file).isFile()) throw new Error('not a file')
      let body: Buffer | string = readFileSync(file)
      if (extname(file) === '.html') body = body.toString('utf8').replaceAll('__FRAME_ORIGIN__', frameOrigin())
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      res.end(body)
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
    }
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as any).port as number
}

export async function serveTurnstileFixture(root: string): Promise<ServedFixture> {
  let framePort = 0
  const frame = createServer(handler(root, () => `http://127.0.0.1:${framePort}`))
  framePort = await listen(frame)
  const main = createServer(handler(root, () => `http://127.0.0.1:${framePort}`))
  const port = await listen(main)
  const origin = `http://127.0.0.1:${port}`, frameOrigin = `http://127.0.0.1:${framePort}`
  return {
    origin,
    frameOrigin,
    close: () => new Promise<void>((resolve) => {
      let left = 2
      const done = () => { if (--left === 0) resolve() }
      main.close(done)
      frame.close(done)
    }),
  }
}
