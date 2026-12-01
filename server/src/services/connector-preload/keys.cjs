'use strict'
/*
 * Loaded first (node --require) by a third-party connector that Faro runs with Node directly. Faro hands that process
 * the values the person typed for it (its API key, token…) as the first line on its stdin, and this file sets them in
 * process.env before the connector's own code loads. They are never in the environment the process was started with:
 * any process of the same user can read that (sysctl KERN_PROCARGS2), the boxes included.
 *
 * It reads that one line and not a byte more, so the connector's MCP stream starts right after it. Without the mark
 * Faro puts in the environment (a connector started by hand) it does nothing. The mark is removed at once, so no
 * process the connector starts waits for a line that is not coming.
 */
const fs = require('node:fs')

const MARK = 'FARO_CONNECTOR_CONFIG'

function line() {
  const bytes = []
  const one = Buffer.alloc(1)
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    let n
    try {
      n = fs.readSync(0, one, 0, 1, null)
    } catch (e) {
      if (e && e.code === 'EAGAIN') {
        Atomics.wait(pause, 0, 0, 5)
        continue
      }
      break
    }
    if (n === 0 || one[0] === 10) break
    bytes.push(one[0])
    if (bytes.length > 4 * 1024 * 1024) break
  }
  return Buffer.from(bytes).toString('utf8')
}

if (process.env[MARK] === '1') {
  delete process.env[MARK]
  try {
    const m = JSON.parse(line())
    if (m && m.jsonrpc === '2.0' && m.method === 'faro/configure' && m.params && typeof m.params === 'object' && !Array.isArray(m.params)) {
      for (const [k, v] of Object.entries(m.params)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string') process.env[k] = v
    }
  } catch {
    // Nothing usable came: the connector starts without those values, as it would with none typed.
  }
}
