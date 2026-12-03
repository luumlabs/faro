import { lookup } from 'node:dns/promises'
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { insideAddress, usableAnswers, type AddressCheck } from '../../../shared/inside-address.ts'
import { ToolError } from './types.ts'

export const articleHeaders = {
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5',
}

/*
 * Agents may only reach the public internet. Every hostname is resolved and each address checked, so names
 * that point inside (localtest.me, rebinding), IPv6 forms and mapped IPv4 are caught, and redirects are
 * followed one hop at a time through the same check. The connection itself is made to an address that passed
 * the check (the socket's own DNS lookup is the guarded one), so a name that answers "public" to the check and
 * "127.0.0.1" a millisecond later (DNS rebinding) never reaches this Mac or the local network.
 *
 * Which addresses are inside is shared with the agents' browser (shared/inside-address.ts): the fixed ranges, and
 * the networks this Mac is on, so a NAS with a global IPv6 address next to it is as local as one at 192.168.1.20.
 * A name's answers on those networks are left out rather than refusing it (usableAnswers), since the connection
 * goes only to the answers that passed.
 */

export function isPrivateAddress(ip: string): boolean {
  return !!insideAddress(ip)
}

/** Throws unless the URL is http(s) to a host with a public address to connect to and none inside by range (usableAnswers). */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ToolError('URL inválida')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new ToolError('Solo direcciones http(s)')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (/(^|\.)(localhost|local|internal|home\.arpa|ts\.net)$/i.test(host)) throw new ToolError('No accedo a direcciones de tu red local')
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => a.address)
  if (!addrs.length) throw new ToolError(`No pude resolver ${host}`)
  if (!(await usableAnswers(addrs)).length) throw new ToolError('No accedo a direcciones de tu red local')
  return url
}

/** Resolves a hostname to every address it has (replaceable in tests). */
export type Resolver = (hostname: string, callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void

const systemResolver: Resolver = (hostname, callback) => dnsLookup(hostname, { all: true, verbatim: true }, callback)

/**
 * The DNS lookup the socket itself uses: the address it connects to is one that was checked here, in the same
 * resolution. A private address in the answer refuses the whole name; one on a network this Mac is on is left out
 * (usableAnswers). `inside` is the check (tests give it their own interfaces).
 */
export function guardedLookup(resolve: Resolver = systemResolver, inside: AddressCheck = insideAddress): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, (err, addresses) => {
      if (err) return callback(err, '')
      const list = (addresses ?? []).filter((a) => !options.family || a.family === options.family)
      if (!list.length) return callback(Object.assign(new Error(`No pude resolver ${hostname}`), { code: 'ENOTFOUND' }), '')
      usableAnswers(
        list.map((a) => a.address),
        inside,
      ).then(
        (usable) => {
          const left = list.filter((a) => usable.includes(a.address))
          if (!left.length) return callback(Object.assign(new ToolError('No accedo a direcciones de tu red local'), { code: 'EFARONET' }), '')
          if (options.all) return callback(null, left)
          callback(null, left[0]!.address, left[0]!.family)
        },
        (e) => callback(e, ''),
      )
    })
  }
}

const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'x-subscription-token', 'x-goog-api-key'])
const DEFAULT_FETCH_TIMEOUT_MS = 30_000

/**
 * One HTTP(S) request (no redirects followed) whose socket connects through `lookup`. Answers with a standard
 * Response so callers read it like fetch().
 */
export function fetchOnce(url: URL, init: RequestInit, maxBytes: number, lookupFn: LookupFunction): Promise<{ res: Response; body: string; bytes: Buffer }> {
  const headers: Record<string, string> = { 'accept-encoding': 'gzip, deflate, br' }
  new Headers(init.headers).forEach((v, k) => (headers[k] = v))
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
  return new Promise((resolvePromise, reject) => {
    const req = request(url, { method: init.method ?? 'GET', headers, lookup: lookupFn, signal }, (res: IncomingMessage) => {
      const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase()
      const zlibOpts = { maxOutputLength: maxBytes + 1 }
      const decompressor =
        encoding === 'gzip' || encoding === 'x-gzip'
          ? createGunzip(zlibOpts)
          : encoding === 'br'
            ? createBrotliDecompress(zlibOpts)
            : encoding === 'deflate'
              ? createInflate(zlibOpts)
              : undefined
      const stream = decompressor ? res.pipe(decompressor) : res
      const chunks: Buffer[] = []
      let total = 0
      let done = false
      const finish = () => {
        if (done) return
        done = true
        const out = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined || k === 'content-encoding' || k === 'content-length') continue
          for (const one of Array.isArray(v) ? v : [v]) out.append(k, one)
        }
        const status = res.statusCode ?? 502
        const response = new Response(null, { status: status >= 200 && status <= 599 ? status : 502, statusText: res.statusMessage ?? '', headers: out })
        const bytes = Buffer.concat(chunks)
        resolvePromise({ res: response, body: new TextDecoder().decode(bytes), bytes })
      }
      stream.on('data', (c: Buffer) => {
        if (done) return
        const remaining = maxBytes - total
        if (remaining <= 0) {
          finish()
          decompressor?.destroy()
          res.destroy()
          return
        }
        const piece = c.length > remaining ? c.subarray(0, remaining) : c
        total += piece.length
        chunks.push(piece)
        if (total >= maxBytes) {
          finish()
          decompressor?.destroy()
          res.destroy()
        }
      })
      stream.on('end', finish)
      stream.on('error', (e: any) => {
        if (done) return
        if (e?.code === 'ERR_BUFFER_TOO_LARGE' || e?.code === 'ERR_OUT_OF_RANGE' || /maxOutputLength/i.test(String(e?.message))) {
          finish()
          decompressor?.destroy()
          res.destroy()
          return
        }
        reject(e)
      })
      res.on('error', (e) => (done ? undefined : reject(e)))
    })
    req.on('error', (e: any) => reject(e?.code === 'EFARONET' || e instanceof ToolError ? new ToolError('No accedo a direcciones de tu red local') : e))
    if (init.body !== undefined && init.body !== null) req.end(typeof init.body === 'string' ? init.body : Buffer.from(init.body as ArrayBuffer))
    else req.end()
  })
}

/** Check caller scope before DNS at every hop, connect only to checked public addresses and cap the body size. */
export async function safeFetch(raw: string, init: RequestInit = {}, maxBytes = 3_000_000, allowUrl?: (url: string) => boolean): Promise<{ res: Response; body: string; bytes: Buffer; url: string }> {
  const permitted = (target: string) => {
    init.signal?.throwIfAborted()
    if (allowUrl && !allowUrl(target)) throw new ToolError('La URL está fuera de los dominios solicitados')
    return assertPublicUrl(target)
  }
  let url = await permitted(raw)
  let nextInit: RequestInit = init
  const lookupFn = guardedLookup()
  for (let hop = 0; hop < 6; hop++) {
    init.signal?.throwIfAborted()
    const { res, body, bytes } = await fetchOnce(url, nextInit, maxBytes, lookupFn)
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (nextInit.redirect === 'error') throw new ToolError('La fuente no permite seguir redirecciones')
      const nextUrl = await permitted(new URL(res.headers.get('location')!, url).toString())
      const crossOrigin = nextUrl.origin !== url.origin
      const cleanHeaders = new Headers(nextInit.headers)
      if (crossOrigin) {
        for (const h of SENSITIVE_REDIRECT_HEADERS) cleanHeaders.delete(h)
      }
      const method = (nextInit.method ?? 'GET').toUpperCase()
      const downgradeToGet = method !== 'GET' && method !== 'HEAD' && (res.status === 301 || res.status === 302 || res.status === 303 || crossOrigin)
      nextInit = {
        ...nextInit,
        headers: cleanHeaders,
        ...(downgradeToGet ? { method: 'GET', body: undefined } : {}),
      }
      url = nextUrl
      continue
    }
    return { res, body, bytes, url: url.toString() }
  }
  throw new ToolError('Demasiadas redirecciones')
}
