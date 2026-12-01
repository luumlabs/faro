/*
 * Web development only (`platform === 'web'`): a browser tab reaches a server named in the URL hash,
 * `#server=…&token=…`, and remembers it for the next load. Pure, so its one rule can be tested
 * (ui/test/dev-connection.test.ts):
 *
 * the access token never stays in the address bar. Once read it is taken out of the URL (and with it out of the
 * history entry, a copied link, a screenshot or a shared screen); anything else in the hash is left as it was.
 */

export interface DevEnv {
  /** `location.hash`. */
  hash: string
  /** `location.pathname + location.search`: what the URL is without its hash. */
  path: string
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void }
  /** Rewrites the current history entry's URL (history.replaceState). */
  replace(url: string): void
}

const SERVER_KEY = 'faro.dev.server'
const TOKEN_KEY = 'faro.dev.token'

export function readDevConnection(env: DevEnv): { baseUrl: string; token: string } | null {
  const raw = env.hash.replace(/^#/, '')
  const params = new URLSearchParams(raw)
  const server = params.get('server') ?? env.storage.getItem(SERVER_KEY)
  const token = params.get('token') ?? env.storage.getItem(TOKEN_KEY)
  if (params.has('server') || params.has('token')) {
    // Out of the address bar whether or not the pair was complete: a token alone is a token all the same.
    const rest = raw.split('&').filter((p) => !/^(server|token)(=|$)/.test(p)).join('&')
    env.replace(rest ? `${env.path}#${rest}` : env.path)
  }
  if (!server || !token) return null
  env.storage.setItem(SERVER_KEY, server)
  env.storage.setItem(TOKEN_KEY, token)
  return { baseUrl: server, token }
}
