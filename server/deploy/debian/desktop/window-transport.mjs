// SPDX-License-Identifier: AGPL-3.0-only
// The GTK window retains the listening FD, so its address cannot become another
// app's while WebKit holds conversation data. Each new connection reaches the
// current service through its private Unix socket, including after a restart.
import { lstatSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { dirname, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'

const [descriptor, socketPath, baseId] = process.argv.slice(2)
const input = createInterface({ input: process.stdin })
const active = new Set()
let server
input.on('close', () => {
  server?.close()
  for (const connection of active) connection.destroy()
})
input.once('line', key => {
  if (!/^[a-f0-9]{64}$/.test(key) || !/^\d+$/.test(descriptor) || !isAbsolute(socketPath) || !/^[a-f0-9-]{36}$/.test(baseId)) {
    process.exitCode = 1
    input.close()
    return
  }
  server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, client => {
    try {
      const dir = lstatSync(dirname(socketPath)), endpoint = lstatSync(socketPath)
      if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) || !endpoint.isSocket() || endpoint.uid !== process.getuid()) {
        client.destroy()
        return
      }
    } catch { client.destroy(); return }
    active.add(client)
    const connect = request({ socketPath, method: 'CONNECT', path: '/local-chat', agent: false,
      headers: { Host: 'localhost', 'X-Faro-Window': key, 'X-Faro-Base': baseId } })
    const timeout = setTimeout(() => connect.destroy(), 4000)
    client.once('error', () => client.destroy())
    client.once('close', () => { active.delete(client); connect.destroy() })
    connect.once('error', () => { clearTimeout(timeout); client.destroy() })
    connect.once('response', res => { clearTimeout(timeout); res.destroy(); client.destroy() })
    connect.once('connect', (res, stream, head) => {
      clearTimeout(timeout)
      if (res.statusCode !== 200 || head.length || client.destroyed) { stream.destroy(); client.destroy(); return }
      stream.once('error', () => stream.destroy())
      stream.once('close', () => client.destroy())
      client.once('close', () => stream.destroy())
      client.pipe(stream).pipe(client)
    })
    connect.end()
  })
  server.maxConnections = 64
  server.listen({ fd: Number(descriptor) })
})
