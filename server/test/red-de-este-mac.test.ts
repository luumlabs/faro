import { test } from 'node:test'
import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'
import type { LookupAddress } from 'node:dns'
import { askIpv4only, insideChecker, usableAnswers, type InsideOptions, type Interfaces } from '../../shared/inside-address.ts'
import { guardedLookup, isPrivateAddress, type Resolver } from '../src/tools/netguard.ts'

/*
 * The agents reach only the public internet, and "inside" includes the networks this Mac is on (shared/inside-address.ts,
 * used by the server's fetches and by the desktop's browser and proxy). With IPv6 the devices at home have global
 * addresses: the fixed ranges alone let them through. The interfaces here are made up, so nothing depends on where the
 * Mac running the tests is; so is the NAT64 answer (none unless a test gives one), so no test asks the real DNS.
 */

const checker = (list: Interfaces, more: InsideOptions = {}) => insideChecker({ interfaces: () => list, nat64: async () => [], ...more })

/** A Mac at home: IPv4 on a public /24 (some ISPs and campuses do that) and IPv6 from a /56 the ISP delegated. */
const home: Interfaces = {
  lo0: [
    { address: '127.0.0.1', cidr: '127.0.0.1/8', internal: true },
    { address: '::1', cidr: '::1/128', internal: true },
  ],
  en0: [
    { address: '203.0.113.40', cidr: '203.0.113.40/24', internal: false },
    { address: 'fe80::1c2b:3d4e:5f60:7a8b', cidr: 'fe80::1c2b:3d4e:5f60:7a8b/64', internal: false },
    // The stable address and a temporary one, both in the link's /64.
    { address: '2a0c:5a80:1234:5601:1c2b:3d4e:5f60:7a8b', cidr: '2a0c:5a80:1234:5601:1c2b:3d4e:5f60:7a8b/64', internal: false },
    { address: '2a0c:5a80:1234:5601:8d3e:11aa:2bb3:c4d5', cidr: '2a0c:5a80:1234:5601:8d3e:11aa:2bb3:c4d5/64', internal: false },
  ],
}

test('the networks this Mac is on are inside: its IPv4 subnet, its global IPv6 /64 and the /56 around it', () => {
  const inside = checker(home)
  for (const ip of [
    '203.0.113.7', // a neighbour on the IPv4 subnet
    '::ffff:203.0.113.7',
    '64:ff9b::203.0.113.7', // the same, through NAT64
    '2a0c:5a80:1234:5601::99', // the NAS on the same /64
    '[2a0c:5a80:1234:5601::99]',
    '2a0c:5a80:1234:5600::1', // the router, at the bottom of the /56
    '2a0c:5a80:1234:56ff::5', // another /64 of the same home (a guest network)
    '2a0c:5a80:1234:5601:1c2b:3d4e:5f60:7a8b', // the Mac itself
  ])
    assert.ok(inside(ip), ip)
  for (const ip of ['203.0.114.7', '2a0c:5a80:1234:5701::99', '2a0c:5a80:1235::1', '2606:4700:4700::1111', '1.1.1.1', '64:ff9b::8.8.8.8'])
    assert.ok(!inside(ip), ip)
  // The fixed ranges still hold, whatever the interfaces.
  for (const ip of ['192.168.1.20', '::1', 'fd7a:115c:a1e0::1', 'fe80::1%en0', '2002:c0a8:101::1']) assert.ok(inside(ip), ip)
  // On a Mac elsewhere, the same neighbours are just public addresses: the gap this closes.
  const elsewhere = checker({})
  for (const ip of ['2a0c:5a80:1234:5601::99', '2a0c:5a80:1234:56ff::5', '203.0.113.7']) assert.ok(!elsewhere(ip), ip)
})

test('a broken mask on an interface (a VPN\'s /0) is not taken as a network: the internet stays reachable', () => {
  const vpn: Interfaces = {
    utun4: [
      { address: '198.51.100.77', cidr: '198.51.100.77/0' },
      { address: '203.0.113.9', cidr: null },
      { address: '2001:db8:aaaa:1::2', cidr: '2001:db8:aaaa:1::2/0' },
    ],
  }
  const inside = checker(vpn)
  for (const ip of ['8.8.8.8', '198.51.100.78', '2606:4700:4700::1111', '2001:db8:bbbb::1', '2001:db8:aaaa:ff::1']) assert.ok(!inside(ip), ip)
  // The Mac's own addresses still count, mask or not.
  for (const ip of ['198.51.100.77', '203.0.113.9', '2001:db8:aaaa:1::2']) assert.ok(inside(ip), ip)
})

test('a PPP link\'s mask by address class, or a private address with a wide mask, adds no public network', () => {
  const inside = checker({
    // PPPoE straight to the modem, or an L2TP VPN: pppd gives 81.x a /8 and 150.x a /16.
    ppp0: [{ address: '81.32.10.5', cidr: '81.32.10.5/8', internal: false }],
    ppp1: [{ address: '150.10.20.30', cidr: '150.10.20.30/16', internal: false }],
    // A misconfigured LAN: its own network is private already; the /8 would add only public space (GitHub's 192.30.252.0/22).
    en0: [{ address: '192.168.1.5', cidr: '192.168.1.5/8', internal: false }],
    // A public /12 is no link's network either.
    en1: [{ address: '45.67.89.10', cidr: '45.67.89.10/12', internal: false }],
  })
  for (const ip of ['81.200.1.1', '81.32.10.6', '150.10.99.1', '192.30.255.113', '45.70.1.1']) assert.ok(!inside(ip), ip)
  for (const ip of ['81.32.10.5', '150.10.20.30', '45.67.89.10', '192.168.200.1']) assert.ok(inside(ip), ip)
})

test('a VPN tunnel\'s global IPv6 address has no home /56 around it: the provider\'s neighbours stay public', () => {
  const inside = checker({
    // WireGuard to her own VPS, and a commercial VPN.
    utun4: [{ address: '2a01:4f8:c17:1a2b::2', cidr: '2a01:4f8:c17:1a2b::2/128', internal: false }],
    utun5: [{ address: '2a07:b944::2:2', cidr: '2a07:b944::2:2/128', internal: false }],
  })
  for (const ip of ['2a01:4f8:c17:1a77::1', '2a01:4f8:c17:1a2b::1', '2a07:b944::1', '2a07:b944:0:ff::1']) assert.ok(!inside(ip), ip)
  for (const ip of ['2a01:4f8:c17:1a2b::2', '2a07:b944::2:2']) assert.ok(inside(ip), ip)
  // A tunnel that says its prefix keeps it.
  const routed = checker({ utun6: [{ address: '2001:db8:77:1::5', cidr: '2001:db8:77:1::5/64', internal: false }] })
  assert.ok(routed('2001:db8:77:1::9'))
  assert.ok(!routed('2001:db8:77:2::9'))
})

test('on an IPv6-only network, the network\'s own NAT64 prefix inside the /56 is judged by the IPv4 it carries', async () => {
  // Home NAT64 (Tayga, Jool) on a /96 cut from the delegated /56; the Mac also has a public IPv4 /24 to judge by.
  const lan: Interfaces = {
    en0: [
      { address: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f', cidr: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f/64', internal: false },
      { address: '203.0.113.40', cidr: '203.0.113.40/24', internal: false },
    ],
  }
  let asked = 0
  const inside = checker(lan, { nat64: async () => (asked++, ['2a02:1234:5678:abff::c000:aa', '2a02:1234:5678:abff::c000:ab']) })
  await inside.ready()
  for (const ip of ['2a02:1234:5678:abff::140.82.112.3', '2a02:1234:5678:abff::8c52:7003']) assert.equal(inside(ip), false, ip)
  assert.equal(inside('2a02:1234:5678:abff::192.168.1.1'), 'fixed')
  assert.equal(inside('2a02:1234:5678:abff::203.0.113.7'), 'near')
  // The rest of the /56 is still hers.
  for (const ip of ['2a02:1234:5678:ab00::99', '2a02:1234:5678:ab64::8c52:7003', '2a02:1234:5678:abff:0:1::5']) assert.equal(inside(ip), 'near', ip)
  assert.equal(asked, 1)

  // A campus whose DNS64 uses a /64 prefix of RFC 6052 (bits 64-71 skipped) in the same /48.
  const campus = checker({ en0: [{ address: '2001:db8:abcd:10::5', cidr: '2001:db8:abcd:10::5/64', internal: false }] }, { nat64: async () => ['2001:db8:abcd:64:c0:0:aa00:0'] })
  await campus.ready()
  assert.equal(campus('2001:db8:abcd:64:8c:5279:400:0'), false)
  assert.equal(campus('2001:db8:abcd:64:0a:0:100:0'), 'fixed')
  assert.equal(campus('2001:db8:abcd:10::9'), 'near')
})

test('the NAT64 prefix is asked again on another network, a check never waits long for it, and until it comes no IPv4 site is refused', async () => {
  let now: Interfaces = { en0: [{ address: '2a02:1234:5678:ab00::5', cidr: '2a02:1234:5678:ab00::5/64' }] }
  let answer: Promise<string[]> = Promise.resolve(['2a02:1234:5678:abff::c000:aa'])
  let asked = 0
  const inside = insideChecker({ interfaces: () => now, every: 0, nat64: () => (asked++, answer), nat64Wait: 50 })
  await inside.ready()
  assert.equal(inside('2a02:1234:5678:abff::1.1.1.1'), false)
  await inside.ready()
  assert.equal(asked, 1)
  // Another network, whose DNS does not answer: the wait ends on its own, and the last prefix learned stays.
  now = { en0: [{ address: '2a02:1234:5678:cd00::5', cidr: '2a02:1234:5678:cd00::5/64' }] }
  let answerNow!: (addrs: string[]) => void
  answer = new Promise((done) => (answerNow = done))
  const started = performance.now()
  await inside.ready()
  assert.ok(performance.now() - started < 1_000)
  assert.equal(asked, 2)
  // This network's prefix is not known yet, so its /56 does not count: an IPv4 site through it is not refused...
  assert.equal(inside('2a02:1234:5678:cdff::1.1.1.1'), false)
  assert.deepEqual(await usableAnswers(['2a02:1234:5678:cdff::1.1.1.1'], inside), ['2a02:1234:5678:cdff::1.1.1.1'])
  assert.equal(inside('2a02:1234:5678:cd10::5'), false)
  // ...while its own /64 still does, and so does the last prefix learned.
  assert.equal(inside('2a02:1234:5678:cd00::99'), 'near')
  assert.equal(inside('2a02:1234:5678:abff::10.0.0.1'), 'fixed')
  assert.equal(inside('2a02:1234:5678:abff::1.1.1.1'), false)
  // The answer comes late: from then on this network's prefix is known, and its /56 counts again.
  answerNow(['2a02:1234:5678:cdff::c000:aa'])
  await new Promise((done) => setTimeout(done, 0))
  assert.equal(inside('2a02:1234:5678:cdff::1.1.1.1'), false)
  assert.equal(inside('2a02:1234:5678:cdff::10.0.0.1'), 'fixed')
  assert.equal(inside('2a02:1234:5678:cd10::5'), 'near')
  assert.equal(asked, 2)
  // A Mac without global IPv6 asks nothing.
  now = { en0: [{ address: '192.168.1.5', cidr: '192.168.1.5/24' }] }
  await inside.ready()
  assert.equal(asked, 2)
})

/** An IPv6 address as a number (a trailing dotted IPv4 counts as two groups), and back as eight groups. */
function v6(ip: string): bigint {
  const dotted = ip.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  const s = dotted ? `${ip.slice(0, -dotted[0].length)}${((+dotted[1]! << 8) | +dotted[2]!).toString(16)}:${((+dotted[3]! << 8) | +dotted[4]!).toString(16)}` : ip
  const [head, tail] = s.split('::')
  const a = head ? head.split(':') : []
  const b = tail ? tail.split(':') : []
  const groups = s.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n)
}
const v6Text = (n: bigint) => Array.from({ length: 8 }, (_, i) => ((n >> BigInt(112 - 16 * i)) & 0xffffn).toString(16)).join(':')

/** What a NAT64 with prefix `prefix`/`bits` makes of an IPv4 address (RFC 6052 §2.2: bits 64-71 stay zero). */
function synth(prefix: string, bits: number, ip: string): string {
  let n = v6(prefix)
  let at = bits
  for (const octet of ip.split('.')) {
    if (at === 64) at += 8
    n |= BigInt(octet) << BigInt(120 - at)
    at += 8
  }
  return v6Text(n)
}

/** What ipv4only.arpa answers through a NAT64 with that prefix. */
const ipv4only = (prefix: string, bits: number) => [synth(prefix, bits, '192.0.0.170'), synth(prefix, bits, '192.0.0.171')]

// An IPv6-only home: a delegated /56 and nothing else.
const sixOnly: Interfaces = {
  en0: [{ address: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f', cidr: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f/64', internal: false }],
}
// The same home with IPv4 too (dual stack), a public /24 to judge "near" IPv4 addresses by.
const dualStack: Interfaces = { en0: [...sixOnly.en0!, { address: '203.0.113.40', cidr: '203.0.113.40/24', internal: false }] }
const PUBLIC_V4 = ['140.82.112.3', '104.16.132.229', '93.184.216.34', '1.1.1.1']
const INSIDE_V4 = ['10.1.2.3', '192.168.1.1', '127.0.0.1', '169.254.169.254', '0.0.0.0']

test('in 64:ff9b::/32, only the well-known /96 is read by its last 32 bits: at another length, with no prefix known, the IPv4 sites stay reachable', async () => {
  const inside = checker(sixOnly)
  await inside.ready()
  // A NAT64 at /32 to /64 inside 64:ff9b::/32 or the local-use 64:ff9b:1::/48 (RFC 8215): their last 32 bits are zero
  // or a stray octet (0.0.0.0, 229.0.0.0), never the site.
  for (const [prefix, bits] of [['64:ff9b::', 32], ['64:ff9b:100::', 40], ['64:ff9b:1::', 48], ['64:ff9b:1:ab00::', 56], ['64:ff9b:1:abcd::', 64], ['64:ff9b::', 64]] as const) {
    for (const ip of PUBLIC_V4) {
      const a = synth(prefix, bits, ip)
      assert.equal(inside(a), false, `${prefix}/${bits} ${ip} ${a}`)
      assert.deepEqual(await usableAnswers([a], inside), [a], a)
    }
  }
  // The well-known /96 is judged by the IPv4 it carries, as always.
  for (const ip of INSIDE_V4) assert.equal(inside(synth('64:ff9b::', 96, ip)), 'fixed', ip)
  for (const ip of PUBLIC_V4) assert.equal(inside(synth('64:ff9b::', 96, ip)), false, ip)
  const both = checker(dualStack)
  await both.ready()
  assert.equal(both('64:ff9b::203.0.113.7'), 'near')
})

test('the network\'s NAT64 prefix is learned with its length, /32 to /96, and what is under it judged by the IPv4 it carries', async () => {
  // RFC 6052 §2.4's own examples for 192.0.2.33, first: they check the synthesis this test uses.
  const rfc = [
    ['2001:db8::', 32, '2001:db8:c000:221::'],
    ['2001:db8:100::', 40, '2001:db8:1c0:2:21::'],
    ['2001:db8:122::', 48, '2001:db8:122:c000:2:2100::'],
    ['2001:db8:122:300::', 56, '2001:db8:122:3c0:0:221::'],
    ['2001:db8:122:344::', 64, '2001:db8:122:344:c0:2:2100:0'],
    ['2001:db8:122:344::', 96, '2001:db8:122:344::192.0.2.33'],
  ] as const
  for (const [prefix, bits, address] of rfc) assert.equal(synth(prefix, bits, '192.0.2.33'), v6Text(v6(address)), `${prefix}/${bits}`)
  const prefixes: [string, number][] = [
    ...rfc.map(([prefix, bits]) => [prefix, bits] as [string, number]),
    // The local-use prefix of RFC 8215, at the lengths a home or campus NAT64 cuts from it.
    ['64:ff9b:1::', 48],
    ['64:ff9b:1:ab00::', 56],
    ['64:ff9b:1:abcd::', 64],
    ['64:ff9b:1:abcd::', 96],
    // A home NAT64 cut from the /56 this Mac is in, at /64 and /96.
    ['2a02:1234:5678:abff::', 64],
    ['2a02:1234:5678:abff::', 96],
  ]
  for (const [prefix, bits] of prefixes) {
    const at = `${prefix}/${bits}`
    const inside = checker(sixOnly, { nat64: async () => ipv4only(prefix, bits) })
    await inside.ready()
    for (const ip of [...PUBLIC_V4, '192.0.2.33']) {
      const a = synth(prefix, bits, ip)
      assert.equal(inside(a), false, `${at} ${ip}`)
      assert.deepEqual(await usableAnswers([a], inside), [a], `${at} ${ip}`)
    }
    for (const ip of INSIDE_V4) assert.equal(inside(synth(prefix, bits, ip)), 'fixed', `${at} ${ip}`)
    // Her network is still hers: the /64 and the rest of the /56; and with IPv4 too, her IPv4 network through the NAT64.
    for (const ip of ['2a02:1234:5678:ab00::99', '2a02:1234:5678:ab10::5']) assert.equal(inside(ip), 'near', `${at} ${ip}`)
    const both = checker(dualStack, { nat64: async () => ipv4only(prefix, bits) })
    await both.ready()
    assert.equal(both(synth(prefix, bits, '203.0.113.7')), 'near', at)
  }
})

test('a new temporary address does not throw away the NAT64 prefix, nor ask for it again', async () => {
  const stable = { address: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f', cidr: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f/64', internal: false }
  const temp1 = { address: '2a02:1234:5678:ab00:8d1e:22aa:9b10:4c01', cidr: '2a02:1234:5678:ab00:8d1e:22aa:9b10:4c01/64', internal: false }
  const temp2 = { address: '2a02:1234:5678:ab00:51f7:e2c3:aa01:77de', cidr: '2a02:1234:5678:ab00:51f7:e2c3:aa01:77de/64', internal: false }
  let now: Interfaces = { en0: [stable, temp1] }
  let dns: 'ok' | 'down' | 'offline' = 'ok'
  let asked = 0
  const inside = insideChecker({
    interfaces: () => now,
    every: 0,
    nat64: async () => {
      asked++
      if (dns === 'down') throw Object.assign(new Error('getaddrinfo EAI_AGAIN ipv4only.arpa'), { code: 'EAI_AGAIN' })
      return dns === 'offline' ? [] : ipv4only('2a02:1234:5678:abff::', 96)
    },
  })
  const github = synth('2a02:1234:5678:abff::', 96, '140.82.112.3')
  assert.deepEqual(await usableAnswers([github], inside), [github])
  // macOS adds a temporary address, then drops the old one, while the DNS has a hiccup or the Mac is offline.
  for (const [list, state] of [[[stable, temp1, temp2], 'down'], [[stable, temp2], 'offline']] as const) {
    now = { en0: [...list] }
    dns = state
    assert.deepEqual(await usableAnswers([github], inside), [github], state)
    assert.equal(inside(synth('2a02:1234:5678:abff::', 96, '10.0.0.1')), 'fixed', state)
    assert.equal(inside('2a02:1234:5678:ab10::5'), 'near', state)
  }
  assert.equal(asked, 1)
})

test('a failed ask for the NAT64 prefix never refuses the IPv4 sites: the last prefix stays, and with none they count as public', async () => {
  const error = () => Object.assign(new Error('getaddrinfo ESERVFAIL ipv4only.arpa'), { code: 'ESERVFAIL' })
  // No prefix ever learned: a site through the network's NAT64 in her /56 goes through, the server's own lookup too.
  const never = checker(sixOnly, { nat64: async () => Promise.reject(error()) })
  await never.ready()
  const site = synth('2a02:1234:5678:abff::', 96, '140.82.112.3')
  assert.equal(never(site), false)
  const { err, list } = await new Promise<{ err: NodeJS.ErrnoException | null; list: LookupAddress[] }>((done) =>
    guardedLookup((_h, cb) => cb(null, [{ address: site, family: 6 }]), never)('github.com', { all: true }, (err, list) => done({ err, list: list as unknown as LookupAddress[] })),
  )
  assert.equal(err, null)
  assert.deepEqual(list, [{ address: site, family: 6 }])
  // What does not depend on the prefix still holds: her /64, the well-known prefix, the fixed ranges.
  assert.equal(never('2a02:1234:5678:ab00::99'), 'near')
  assert.equal(never('64:ff9b::10.0.0.1'), 'fixed')
  assert.equal(never('192.168.1.1'), 'fixed')

  // A prefix learned on one network, then another network whose DNS fails; a minute later it answers.
  let now: Interfaces = sixOnly
  let fail = false
  let asked = 0
  let clock = 0
  const inside = insideChecker({
    interfaces: () => now,
    every: 0,
    clock: () => clock,
    nat64: async () => {
      asked++
      if (fail) throw error()
      return ipv4only(now === sixOnly ? '2a02:1234:5678:abff::' : '2a02:1234:5678:cdff::', 64)
    },
  })
  await inside.ready()
  assert.equal(inside(synth('2a02:1234:5678:abff::', 64, '10.0.0.1')), 'fixed')
  now = { en0: [{ address: '2a02:1234:5678:cd00::5', cidr: '2a02:1234:5678:cd00::5/64', internal: false }] }
  fail = true
  await inside.ready()
  assert.equal(asked, 2)
  const there = synth('2a02:1234:5678:cdff::', 64, '140.82.112.3')
  assert.deepEqual(await usableAnswers([there], inside), [there])
  assert.equal(inside('2a02:1234:5678:cd10::5'), false)
  assert.equal(inside('2a02:1234:5678:cd00::99'), 'near')
  // The last prefix learned still judges what is under it.
  assert.equal(inside(synth('2a02:1234:5678:abff::', 64, '10.0.0.1')), 'fixed')
  assert.equal(inside(synth('2a02:1234:5678:abff::', 64, '140.82.112.3')), false)
  // Not asked again for a minute; then it is, and this network's answer takes the old one's place.
  clock = 30_000
  await inside.ready()
  assert.equal(asked, 2)
  fail = false
  clock = 60_000
  await inside.ready()
  assert.equal(asked, 3)
  assert.equal(inside(there), false)
  assert.equal(inside(synth('2a02:1234:5678:cdff::', 64, '10.0.0.1')), 'fixed')
  assert.equal(inside('2a02:1234:5678:cd10::5'), 'near')
  assert.equal(inside(synth('2a02:1234:5678:abff::', 64, '10.0.0.1')), false)
})

// Another network, in another provider's space: its own /64 and nothing near her home.
const elsewhere: Interfaces = { en0: [{ address: '2a02:9999:1111:cd00::5', cidr: '2a02:9999:1111:cd00::5/64', internal: false }] }

test('a NAT64 prefix in 64:ff9b::/32 learned on another network does not judge this one\'s: until its answer comes, the IPv4 sites stay reachable', async () => {
  const error = () => Object.assign(new Error('getaddrinfo EAI_AGAIN ipv4only.arpa'), { code: 'EAI_AGAIN' })
  // The first network's NAT64 sits at 64:ff9b::/64 or at the local-use 64:ff9b:1::/48; the next one's at the /96 of
  // the same space, and its DNS fails right after joining.
  for (const [prefix, bits, next, github] of [
    ['64:ff9b::', 64, '64:ff9b::', '64:ff9b::8c52:7003'],
    ['64:ff9b:1::', 48, '64:ff9b:1::', '64:ff9b:1::8c52:7003'],
  ] as const) {
    const at = `${prefix}/${bits}`
    let now = sixOnly
    let asked = 0
    const inside = insideChecker({
      interfaces: () => now,
      every: 0,
      nat64: async () => {
        if (asked++) throw error()
        return ipv4only(prefix, bits)
      },
    })
    await inside.ready()
    // On its own network that prefix judges what is under it; under the well-known /96 an address is read as such.
    assert.equal(inside(synth(prefix, bits, '10.0.0.1')), 'fixed', at)
    assert.equal(inside(synth(prefix, bits, '140.82.112.3')), false, at)
    assert.equal(inside('64:ff9b::8c52:7003'), false, at)
    now = elsewhere
    await inside.ready()
    assert.equal(asked, 2, at)
    for (const a of [github, ...PUBLIC_V4.map((ip) => synth(next, 96, ip))]) {
      assert.equal(inside(a), false, `${at} ${a}`)
      assert.deepEqual(await usableAnswers([a], inside), [a], `${at} ${a}`)
    }
    // The well-known prefix still carries its IPv4 address.
    assert.equal(inside('64:ff9b::10.0.0.1'), 'fixed', at)
  }
})

test('a late answer from a network the Mac has left does not replace the prefix of the one it went back to', async () => {
  let now = sixOnly
  let answerThere!: (addrs: string[]) => void
  let asked = 0
  const inside = insideChecker({
    interfaces: () => now,
    every: 0,
    nat64Wait: 20,
    nat64: () => (asked++, now === sixOnly ? Promise.resolve(ipv4only('2a02:1234:5678:abff::', 96)) : new Promise((done) => (answerThere = done))),
  })
  await inside.ready()
  const router = synth('2a02:1234:5678:abff::', 96, '10.0.0.1')
  assert.equal(inside(router), 'fixed')
  // To a network whose DNS is slow, and back home before it answers: home's prefix is known, so nothing is asked there.
  now = elsewhere
  await inside.ready()
  now = sixOnly
  await inside.ready()
  assert.equal(asked, 2)
  answerThere(ipv4only('2a02:9999:1111:cdff::', 96))
  await new Promise((done) => setTimeout(done, 0))
  // Home's prefix still judges home: the router through its NAT64 stays inside, and so does the rest of the /56.
  assert.equal(inside(router), 'fixed')
  assert.deepEqual(await usableAnswers([router], inside), [])
  assert.equal(inside(synth('2a02:1234:5678:abff::', 96, '140.82.112.3')), false)
  assert.equal(inside('2a02:1234:5678:ab10::5'), 'near')
  // That answer was not taken: back on the other network, its prefix is asked for again.
  now = elsewhere
  await inside.ready()
  assert.equal(asked, 3)
})

test('with IPv4 too, the /56 around her addresses still counts while the NAT64 prefix is late or failing: an IPv4 site answers with its IPv4 address', async () => {
  const six = { address: '2a02:1234:5678:ab00::5', cidr: '2a02:1234:5678:ab00::5/64', internal: false }
  const home: Interfaces = { en0: [six, { address: '192.168.1.5', cidr: '192.168.1.5/24', internal: false }] }
  const error = () => Object.assign(new Error('getaddrinfo ESERVFAIL ipv4only.arpa'), { code: 'ESERVFAIL' })
  const asks: [string, () => Promise<string[]>][] = [
    ['failed', async () => Promise.reject(error())],
    ['late', () => new Promise<string[]>(() => {})],
  ]
  for (const [how, nat64] of asks) {
    const inside = insideChecker({ interfaces: () => home, every: 0, nat64Wait: 20, nat64 })
    await inside.ready()
    // The NAS or printer on the guest /64 stays hers...
    assert.equal(inside('2a02:1234:5678:ab10::5'), 'near', how)
    assert.deepEqual(await usableAnswers(['2a02:1234:5678:ab10::5'], inside), [], how)
    // ...and an IPv4 site synthesized through an unknown NAT64 prefix in the /56 is reached by its IPv4 answer.
    assert.deepEqual(await usableAnswers(['2a02:1234:5678:abff::8c52:7003', '140.82.112.3'], inside), ['140.82.112.3'], how)
  }
  // A self-assigned IPv4 address, one on a tunnel (Tailscale) or one on an interface without her IPv6 (a virtual
  // machine's bridge) is no IPv4 network there: until the prefix comes, the /56 does not count.
  for (const list of [
    { en0: [six, { address: '169.254.10.20', cidr: '169.254.10.20/16', internal: false }] },
    {
      en0: [six],
      utun4: [
        { address: '100.101.102.103', cidr: '100.101.102.103/32', internal: false },
        { address: '2001:db8:77::5', cidr: '2001:db8:77::5/64', internal: false },
      ],
    },
    { en0: [six], bridge100: [{ address: '192.168.64.1', cidr: '192.168.64.1/24', internal: false }] },
  ]) {
    const inside = insideChecker({ interfaces: () => list, every: 0, nat64: async () => Promise.reject(error()) })
    await inside.ready()
    const site = '2a02:1234:5678:abff::8c52:7003'
    assert.deepEqual(await usableAnswers([site], inside), [site], Object.keys(list).join(' '))
    assert.equal(inside('2a02:1234:5678:ab00::99'), 'near')
  }
})

test('no AAAA for ipv4only.arpa means no NAT64 only when its IPv4 answer comes: offline, the ask failed', async () => {
  const notFound = () => Object.assign(new Error('getaddrinfo ENOTFOUND ipv4only.arpa'), { code: 'ENOTFOUND' })
  const looks: number[] = []
  const resolver = (aaaa: string[] | 'none' | 'fail', a: 'ok' | 'none') =>
    (async (_name: string, opts: { family: number }) => {
      looks.push(opts.family)
      if (opts.family === 4) return a === 'ok' ? [{ address: '192.0.0.170', family: 4 }, { address: '192.0.0.171', family: 4 }] : Promise.reject(notFound())
      if (aaaa === 'fail') throw Object.assign(new Error('getaddrinfo EAI_AGAIN ipv4only.arpa'), { code: 'EAI_AGAIN' })
      return aaaa === 'none' ? Promise.reject(notFound()) : aaaa.map((address) => ({ address, family: 6 }))
    }) as unknown as typeof import('node:dns/promises').lookup
  const synthesized = ipv4only('64:ff9b:1::', 48)
  assert.deepEqual(await askIpv4only(resolver(synthesized, 'none')), synthesized)
  assert.deepEqual(looks, [6])
  assert.deepEqual(await askIpv4only(resolver('none', 'ok')), [])
  await assert.rejects(askIpv4only(resolver('none', 'none')), /ENOTFOUND/)
  await assert.rejects(askIpv4only(resolver('fail', 'ok')), /EAI_AGAIN/)

  // Through the check: offline, a site through the NAT64 in her /56 is not refused; once online, the prefix is learned.
  let online = false
  let clock = 0
  const inside = insideChecker({
    interfaces: () => sixOnly,
    every: 0,
    clock: () => clock,
    nat64: () => askIpv4only(online ? resolver(ipv4only('2a02:1234:5678:abff::', 96), 'ok') : resolver('none', 'none')),
  })
  const site = synth('2a02:1234:5678:abff::', 96, '140.82.112.3')
  assert.deepEqual(await usableAnswers([site], inside), [site])
  online = true
  clock = 60_000
  assert.deepEqual(await usableAnswers([site], inside), [site])
  assert.equal(inside(synth('2a02:1234:5678:abff::', 96, '192.168.1.1')), 'fixed')
  assert.equal(inside('2a02:1234:5678:ab10::5'), 'near')
})

test('a name with a public answer and one on a network this Mac is on keeps the public one; a fixed inside answer refuses it', async () => {
  // Campus Wi-Fi: the university's own site has an AAAA next to the Wi-Fi /64 and a public A.
  const inside = checker({ en0: [{ address: '2a02:1234:5678:ab01::40', cidr: '2a02:1234:5678:ab01::40/64' }, { address: '10.20.30.40', cidr: '10.20.30.40/16' }] })
  assert.deepEqual(await usableAnswers(['2a02:1234:5678:ab10::80', '151.101.1.69'], inside), ['151.101.1.69'])
  assert.deepEqual(await usableAnswers(['2a02:1234:5678:ab10::80'], inside), [])
  assert.deepEqual(await usableAnswers(['151.101.1.69', '127.0.0.1'], inside), [])
  assert.deepEqual(await usableAnswers(['151.101.1.69', '10.20.0.1'], inside), [])
  assert.deepEqual(await usableAnswers(['151.101.1.69', 'nonsense'], inside), [])
  assert.deepEqual(await usableAnswers(['2606:4700:4700::1111', '1.1.1.1'], inside), ['2606:4700:4700::1111', '1.1.1.1'])
})

test('the interfaces are read at most every few seconds; a new network is seen once that time has passed', () => {
  let reads = 0
  const counted = insideChecker({ interfaces: () => (reads++, home), nat64: async () => [] })
  for (let i = 0; i < 50; i++) counted('2a0c:5a80:1234:56ff::5')
  assert.equal(reads, 1)
  // The Mac moves to another network (every: 0 stands for the time passing).
  let now: Interfaces = home
  const moving = insideChecker({ interfaces: () => now, every: 0, nat64: async () => [] })
  assert.ok(moving('2a0c:5a80:1234:56ff::5'))
  now = { en0: [{ address: '2a01:4b00:9999:aa10::42', cidr: '2a01:4b00:9999:aa10::42/64' }] }
  assert.ok(!moving('2a0c:5a80:1234:56ff::5'))
  assert.ok(moving('2a01:4b00:9999:aa99::1'))
  // A reading that fails keeps the last one.
  let tries = 0
  const failing = insideChecker({
    interfaces: () => {
      if (tries++ > 0) throw new Error('uv_interface_addresses')
      return home
    },
    every: 0,
    nat64: async () => [],
  })
  assert.ok(failing('2a0c:5a80:1234:56ff::5'))
  assert.ok(failing('2a0c:5a80:1234:56ff::5'))
  assert.equal(tries, 2)
})

test('the socket\'s own lookup refuses a name that answers a neighbour in this Mac\'s /56', async () => {
  const inside = checker(home)
  const answer = (...addresses: string[]): Resolver => (_host, cb) => cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })))
  const look = (resolve: Resolver) =>
    new Promise<{ err: (NodeJS.ErrnoException & { code?: string }) | null; list: LookupAddress[] }>((done) =>
      guardedLookup(resolve, inside)('nas.example', { all: true }, (err, list) => done({ err, list: list as unknown as LookupAddress[] })),
    )
  for (const ip of ['2a0c:5a80:1234:56ff::5', '2a0c:5a80:1234:5601::99', '203.0.113.7']) {
    const { err } = await look(answer(ip))
    assert.equal(err?.code, 'EFARONET', ip)
    assert.match(String(err?.message), /red local/)
  }
  const { err, list } = await look(answer('2606:4700:4700::1111'))
  assert.equal(err, null)
  assert.deepEqual(list, [{ address: '2606:4700:4700::1111', family: 6 }])
  // Her own site: the NAS's global address and the router's public IPv4. The socket gets only the latter (hairpin).
  const own = await look(answer('2a0c:5a80:1234:5601::99', '198.51.100.20'))
  assert.equal(own.err, null)
  assert.deepEqual(own.list, [{ address: '198.51.100.20', family: 4 }])
  assert.equal((await look(answer('198.51.100.20', '192.168.1.20'))).err?.code, 'EFARONET')
})

test('the server\'s guard reads this Mac\'s real interfaces: every address of its own is inside', (t) => {
  let checked = 0
  for (const list of Object.values(networkInterfaces())) {
    for (const e of list ?? []) {
      // Whatever its mask, an address of the Mac is in a fixed range or is the Mac itself.
      if (e.internal) continue
      assert.ok(isPrivateAddress(e.address), `${e.family} ${e.cidr}`)
      checked++
    }
  }
  t.diagnostic(`${checked} addresses of this Mac checked`)
})
