import { PassThrough, type Readable } from 'node:stream'

/*
 * Faro hands this connector its configuration (the Bridge password, the Pass token, private calendar links) as the
 * first line on stdin, before MCP starts, and never in its environment: any process of the same user can read the
 * environment another one was started with (sysctl KERN_PROCARGS2), from inside a box too. Started by hand, without
 * that line, it reads its environment as before.
 */

/** The method of that first line (a JSON-RPC notification, so it reads like the rest of the stream). */
export const CONFIGURE = 'faro/configure'

export type Configuration = Record<string, string | undefined>

/** The configuration a line carries, or null when it is something else (the client's first MCP message). */
export function configurationFrom(line: string): Configuration | null {
  let m: any
  try {
    m = JSON.parse(line)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || m.method !== CONFIGURE || !m.params || typeof m.params !== 'object' || Array.isArray(m.params)) return null
  const out: Configuration = {}
  for (const [k, v] of Object.entries(m.params)) if (/^PROTON_[A-Z0-9_]+$/.test(k) && typeof v === 'string') out[k] = v
  return out
}

/**
 * Reads the configuration from the first line of `stdin`, and returns it with the stream MCP reads from (everything
 * after that line). When the first line is not the configuration, `fallback` is used and the line stays in the stream.
 */
export function readConfiguration(stdin: Readable, fallback: Configuration = process.env): Promise<{ configuration: Configuration; input: Readable }> {
  return new Promise((resolve) => {
    const input = new PassThrough()
    let buffered = Buffer.alloc(0)
    let done = false
    const finish = (configuration: Configuration, rest: Buffer, ended = false) => {
      if (done) return
      done = true
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      if (rest.length) input.write(rest)
      if (ended) input.end()
      else stdin.pipe(input)
      resolve({ configuration, input })
    }
    const onData = (chunk: Buffer | string) => {
      buffered = Buffer.concat([buffered, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
      const nl = buffered.indexOf(10)
      if (nl < 0) return
      const configuration = configurationFrom(buffered.subarray(0, nl).toString('utf8'))
      if (configuration) finish(configuration, buffered.subarray(nl + 1))
      else finish(fallback, buffered)
    }
    const onEnd = () => finish(fallback, buffered, true)
    stdin.on('data', onData)
    stdin.on('end', onEnd)
  })
}
