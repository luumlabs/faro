import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

/*
 * Faro's agents reach only the public internet: this says which addresses are not, for both sides (the server's
 * fetches, server/src/tools/netguard.ts; the agents' browser and its proxy, desktop/src/agent-browser.ts and
 * agent-proxy.ts), so neither lets through what the other refuses.
 *
 * Fixed ranges first: this Mac, private and shared networks (CGNAT, Tailscale), link-local, multicast and reserved;
 * for IPv6 also unique-local and the old site-local, and the forms that carry an IPv4 address a gateway would reach
 * (mapped, compatible, the well-known NAT64 prefix 64:ff9b::/96, 6to4).
 *
 * Then the networks this Mac is on, read from its own interfaces. With IPv6 every device at home has a global address,
 * so the router, the printer or the NAS look public by range alone. The Mac's own addresses are local, and so is an
 * address inside one of its interface prefixes or in the /56 around a global IPv6 address of a LAN interface: what ISPs
 * usually delegate to a home router, which may split it into several /64s (a guest network, a second floor).
 *
 * A tunnel (VPN, PPP) has no home network behind it: its address may sit in a provider's data centre or an ISP's pool,
 * so there only its own prefix counts, and for PPP not even that, since pppd sets the mask by address class (a /8 for
 * 81.x). A private address's network is inside by range already, so its mask, however wide, adds nothing.
 *
 * On an IPv6-only network the IPv4 sites come through a NAT64 prefix: the well-known 64:ff9b::/96 or the network's
 * own, anywhere from a /32 to a /96 (RFC 6052), taken from the local-use 64:ff9b:1::/48 (RFC 8215) or from the
 * network's space, maybe that same /56. Where the IPv4 address sits depends on the prefix's length, so an address is
 * judged by the IPv4 it carries only under a prefix known with its length. The network's is asked for as the OS does
 * (RFC 7050) when the Mac joins another network (a new temporary address stays in its /64 and asks nothing), and the
 * last one learned is kept until another answer comes, except in 64:ff9b::/32: that space is any network's, so another
 * network's prefix there says nothing about this one's. Until this network's answer comes, the /56 around her
 * addresses does not count on an IPv6-only network: a prefix not yet known could be in it, and every IPv4 site would
 * look like her network. With IPv4 too, an IPv4 site also answers with its IPv4 address, and only a synthesized IPv6
 * answer would be left out, never the site, so the /56 counts as always.
 */

/** What os.networkInterfaces() gives, as far as this reads it (tests pass their own). */
export type Interfaces = Record<string, { address: string; cidr: string | null; internal?: boolean }[] | undefined>

/** Where an address is: on the public internet (false), inside by its range alone ('fixed'), or on a network this Mac is on ('near'). */
export type Inside = false | 'fixed' | 'near'

/** A check over addresses; `true` counts as 'fixed' (tests pass plain ones). */
export type AddressCheck = ((ip: string) => Inside | boolean) & { ready?: () => Promise<void> }

export interface InsideCheck {
  (ip: string): Inside
  /** Settles once the check knows the network's NAT64 prefix (asked when the Mac's addresses change), or after a moment without it. */
  ready(): Promise<void>
}

interface Addr {
  v6: boolean
  n: bigint
}
interface Net extends Addr {
  bits: number
}

function v4ToInt(ip: string) {
  return ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0
}

/** The eight 16-bit groups of an IPv6 address (a trailing dotted IPv4 counts as two). */
function v6Groups(addr: string): number[] | undefined {
  let s = addr
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) {
    const n = v4ToInt(dotted[1]!)
    s = `${s.slice(0, -dotted[1]!.length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const [head, tail] = s.split('::')
  const a = head ? head.split(':') : []
  const b = tail ? tail.split(':') : []
  const missing = s.includes('::') ? 8 - a.length - b.length : 0
  const groups = [...a, ...Array(Math.max(0, missing)).fill('0'), ...b].map((g) => parseInt(g || '0', 16))
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined
}

/** An address as a number (32 bits for IPv4, 128 for IPv6); brackets and a zone (%en0) are dropped. */
function parse(ip: string): Addr | undefined {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(s) === 4) return { v6: false, n: BigInt(v4ToInt(s)) }
  if (isIP(s) !== 6) return undefined
  const g = v6Groups(s)
  return g && { v6: true, n: g.reduce((n, x) => (n << 16n) | BigInt(x), 0n) }
}

function net(cidr: string): Net | undefined {
  const [ip, bits] = cidr.split('/')
  const a = parse(ip ?? '')
  const b = Number(bits)
  return a && Number.isInteger(b) && b >= 0 && b <= (a.v6 ? 128 : 32) ? { ...a, bits: b } : undefined
}

function within(a: Addr, nets: Net[]) {
  return nets.some((x) => {
    if (x.v6 !== a.v6) return false
    const shift = BigInt((a.v6 ? 128 : 32) - x.bits)
    return a.n >> shift === x.n >> shift
  })
}

const FIXED_V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4'].map((c) => net(c)!)
// Unique local (includes Tailscale fd7a:…), link local, the old site local, multicast.
const FIXED_V6 = ['fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8'].map((c) => net(c)!)

// 64:ff9b::/96, the well-known NAT64 prefix (its first 96 bits).
const WELL_KNOWN = 0x64ff9bn << 64n
// 64:ff9b::/32 (its first 32 bits): the well-known prefix and the local-use 64:ff9b:1::/48, used by unrelated networks.
const NAT64_SPACE = 0x64ff9bn
// A self-assigned IPv4 address (169.254/16): what macOS gives an interface with no IPv4 network behind it.
const LINK_LOCAL_V4 = net('169.254.0.0/16')!

/**
 * The IPv4 address an address under the well-known NAT64 prefix (64:ff9b::/96) or 6to4 (2002::/16) carries: a gateway
 * reaches it. The rest of 64:ff9b::/32 (the local-use 64:ff9b:1::/48, other lengths) holds it where the network's own
 * prefix length says, so it is read only under a prefix learned for this network (nat64Prefixes).
 */
function carried(a: Addr): Addr | undefined {
  if (a.v6 && a.n >> 32n === WELL_KNOWN) return { v6: false, n: a.n & 0xffffffffn }
  if (a.v6 && a.n >> 112n === 0x2002n) return { v6: false, n: (a.n >> 80n) & 0xffffffffn }
  return undefined
}

function fixedInside(a: Addr): boolean {
  if (!a.v6) return within(a, FIXED_V4)
  // ::, ::1, the old IPv4-compatible form (::a.b.c.d) and IPv4-mapped (::ffff:0:0/96): never public.
  const top = a.n >> 32n
  if (top === 0n || top === 0xffffn) return true
  const v4 = carried(a)
  return within(a, FIXED_V6) || (!!v4 && within(v4, FIXED_V4))
}

/** The IPv4 address under a NAT64 prefix of `bits` (RFC 6052: bits 64-71 are skipped below /96). */
function embedded(n: bigint, bits: number): Addr {
  let v4 = 0n
  for (let i = 0, at = bits; i < 4; i++, at += 8) {
    if (at === 64) at += 8
    v4 = (v4 << 8n) | ((n >> BigInt(120 - at)) & 0xffn)
  }
  return { v6: false, n: v4 }
}

// 192.0.0.170 and .171: what ipv4only.arpa answers, so where they sit in a synthesized answer gives the prefix (RFC 7050).
const WKA = [0xc00000aan, 0xc00000abn]

/** The NAT64 prefixes behind the synthesized answers for ipv4only.arpa, each with its length. */
function nat64Prefixes(answers: string[]): Net[] {
  const out: Net[] = []
  for (const s of answers) {
    const a = parse(s)
    // The well-known prefix and anything inside by range are judged as such already.
    if (!a?.v6 || fixedInside(a)) continue
    // Where 192.0.0.170 or .171 sits gives the length (below /96, bits 64-71 are zero).
    const bits = [96, 64, 56, 48, 40, 32].find((b) => (b === 96 || ((a.n >> 56n) & 0xffn) === 0n) && WKA.includes(embedded(a.n, b).n))
    if (bits === undefined) continue
    const shift = BigInt(128 - bits)
    const p = { v6: true, n: (a.n >> shift) << shift, bits }
    if (!out.some((x) => x.n === p.n && x.bits === p.bits)) out.push(p)
  }
  return out
}

// A shorter prefix than these on an interface is not a link's network (a VPN's /0, a mask set by address class):
// honouring it would make whole swaths of the internet «this network» and leave the agents nowhere to go.
const SHORTEST = { v4: 16, v6: 48 }

// Point-to-point interfaces on macOS: VPNs (utun, ipsec), PPP (PPPoE, L2TP, PPTP) and IPv6 tunnels (gif, stf).
const TUNNEL = /^(utun|ipsec|ppp|gif|stf|tun)\d/

/**
 * The networks this Mac is on: its own addresses and each interface's prefix (`own`), and the /56 around each global
 * IPv6 address of a LAN (`around`). `dual`: a LAN with a global IPv6 address has an IPv4 one too (private or not, but
 * not self-assigned), so IPv4 sites answer with their IPv4 address there; one on a tunnel or on a virtual machine's
 * bridge says nothing about her network.
 */
function localNets(list: Interfaces): { own: Net[]; around: Net[]; dual: boolean } {
  const own: Net[] = []
  const around: Net[] = []
  let dual = false
  for (const [name, entries] of Object.entries(list)) {
    const tunnel = TUNNEL.test(name)
    let v4 = false
    let v6 = false
    for (const e of entries ?? []) {
      if (e.internal) continue
      const a = parse(e.address)
      if (!a) continue
      if (!a.v6 && !within(a, [LINK_LOCAL_V4])) v4 = true
      // A private address's own network is a fixed range already; a wider mask on it could only add public space.
      if (fixedInside(a)) continue
      own.push({ ...a, bits: a.v6 ? 128 : 32 })
      if (a.v6 && !tunnel) {
        around.push({ ...a, bits: 56 })
        v6 = true
      }
      // pppd's mask is the address class's, not a network's.
      const n = e.cidr && !name.startsWith('ppp') ? net(e.cidr) : undefined
      if (n && n.bits >= (n.v6 ? SHORTEST.v6 : SHORTEST.v4)) own.push(n)
    }
    if (v4 && v6) dual = true
  }
  return { own, around, dual }
}

/**
 * The /64s of the Mac's global IPv6 addresses, as one key: when it changes, the Mac is on another network. A new
 * temporary address (they rotate) stays in its /64, so it changes nothing.
 */
function networkKey(list: Interfaces): string {
  const own = Object.values(list).flatMap((entries) => (entries ?? []).filter((e) => !e.internal).map((e) => parse(e.address)))
  const nets = own.filter((a) => a?.v6 && !fixedInside(a)).map((a) => (a!.n >> 64n).toString(16))
  return [...new Set(nets)].sort().join(' ')
}

const notFound = (e: unknown) => ['ENOTFOUND', 'ENODATA'].includes((e as NodeJS.ErrnoException)?.code ?? '')

/**
 * The AAAA answers for ipv4only.arpa through the system resolver, like every other lookup here; none without NAT64.
 * Offline, the resolver says «not found» for every name: only when the name's IPv4 answer (it always has one) comes
 * does no AAAA mean no NAT64; otherwise the ask failed, and is made again later. `look` is for tests.
 */
export async function askIpv4only(look: typeof lookup = lookup): Promise<string[]> {
  const v6 = await look('ipv4only.arpa', { family: 6, all: true }).then(
    (list) => list.map((a) => a.address),
    (e) => (notFound(e) ? [] : Promise.reject(e)),
  )
  if (!v6.length) await look('ipv4only.arpa', { family: 4, all: true })
  return v6
}

export interface InsideOptions {
  /** The Mac's interfaces (tests pass their own). */
  interfaces?: () => Interfaces
  /** For how long one reading of them is used, in ms: they change when the Mac joins another network. */
  every?: number
  /** The AAAA answers for ipv4only.arpa (tests pass their own). */
  nat64?: () => Promise<string[]>
  /** How long a check waits for that answer, in ms, before going on without it. */
  nat64Wait?: number
  /** The time, in ms (tests pass their own). */
  clock?: () => number
}

/** One ask for the NAT64 prefix: on which network, when, and how it went ('late': still unanswered after the wait). */
interface Ask {
  network: string
  at: number
  state: 'asking' | 'late' | 'answered' | 'failed'
}

/** A check like insideAddress, over the given interfaces. */
export function insideChecker({ interfaces = networkInterfaces, every = 5_000, nat64 = () => askIpv4only(), nat64Wait = 1_500, clock = () => performance.now() }: InsideOptions = {}): InsideCheck {
  let readAt = -Infinity
  let own: Net[] = []
  let around: Net[] = []
  let dual = false
  // The network the Mac is on (networkKey), the NAT64 prefixes last learned and the network they were learned on.
  let network = ''
  let prefixes: Net[] = []
  let learnedOn: string | undefined
  let ask: Ask | undefined
  let settled: Promise<void> = Promise.resolve()

  const askNat64 = (now: number) => {
    if (!network || network === learnedOn) return void (settled = Promise.resolve())
    // Asked already on this network: the answer is on its way, or the try failed less than a minute ago (no DNS for a moment).
    if (ask?.network === network && (ask.state === 'asking' || ask.state === 'late' || (ask.state === 'failed' && now - ask.at < 60_000))) return
    const mine: Ask = (ask = { network, at: now, state: 'asking' })
    const answer = new Promise<string[]>((done) => done(nat64())).then(
      (addrs) => {
        mine.state = 'answered'
        // An answer for a network the Mac has left is not this one's, also when it went back to the network the last
        // prefixes were learned on (there nothing is asked): they stay until this network's answer comes.
        if (mine.network !== network) return
        prefixes = nat64Prefixes(addrs)
        learnedOn = mine.network
      },
      () => void (mine.state = 'failed'),
    )
    const wait = new Promise<void>((done) =>
      setTimeout(() => {
        if (mine.state === 'asking') mine.state = 'late'
        done()
      }, nat64Wait).unref?.(),
    )
    settled = Promise.race([answer, wait])
  }
  const local = () => {
    const now = clock()
    if (now - readAt < every) return
    readAt = now
    // A failed reading keeps the last one: the fixed ranges hold either way.
    try {
      const list = interfaces()
      const nets = localNets(list)
      const key = networkKey(list)
      ;({ own, around, dual } = nets)
      network = key
      askNat64(now)
    } catch {}
  }
  // The /56 around her addresses counts once this network's NAT64 prefix is known (or while a check waits for it): on an
  // IPv6-only network an unknown prefix in it would make every IPv4 site look like her network. With IPv4 too it always
  // counts: an IPv4 site answers with its IPv4 address as well, and only the synthesized one is left out.
  const near = () => (dual || network === learnedOn || (ask?.network === network && ask.state === 'asking') ? [...own, ...around] : own)
  const check = (ip: string): Inside => {
    const s = ip.toLowerCase().replace(/^\[|\]$/g, '')
    // ::ffff:a.b.c.d is that IPv4 address (how Node prints a mapped answer); any other mapped form is refused whole.
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    const a = parse(mapped ? mapped[1]! : s)
    if (!a || fixedInside(a)) return 'fixed'
    local()
    // Under a NAT64 prefix learned (this network's, or the last one until this one's comes) it is an IPv4 site reached
    // through the gateway, whatever /56 the prefix sits in, and the IPv4 it carries is where its length says. The
    // well-known /96 is read as such (carried) whatever was learned around it, and another network's prefix in
    // 64:ff9b::/32 does not judge this one's: there, at another length, every IPv4 site would read as 0.0.0.x.
    const stale = network !== learnedOn
    const carries = prefixes
      .filter((p) => within(a, [p]) && a.n >> 32n !== WELL_KNOWN && !(stale && p.n >> 96n === NAT64_SPACE))
      .map((p) => embedded(a.n, p.bits))
    if (carries.length) return carries.some(fixedInside) ? 'fixed' : carries.some((v4) => within(v4, own)) ? 'near' : false
    const v4 = carried(a)
    return within(a, near()) || (!!v4 && within(v4, own)) ? 'near' : false
  }
  return Object.assign(check, {
    ready: () => {
      local()
      return settled
    },
  })
}

/** Any address that is not on the public internet as seen from this Mac (anything that is not an address too). */
export const insideAddress: InsideCheck = insideChecker()

/**
 * The answers of a name a connection may use; none when it must be refused. An answer inside by range refuses the whole
 * name (a rebinding name mixes both). One on a network this Mac is on is only left out: a campus or her own site may
 * publish an IPv6 address there next to a public IPv4 one, reachable as with IPv4 alone. The callers connect only to
 * the answers returned here, so what was left out is never reached.
 */
export async function usableAnswers(addrs: string[], inside: AddressCheck = insideAddress): Promise<string[]> {
  await inside.ready?.()
  const seen = addrs.map((a) => inside(a))
  if (seen.some((k) => k === true || k === 'fixed')) return []
  return addrs.filter((_, i) => !seen[i])
}
