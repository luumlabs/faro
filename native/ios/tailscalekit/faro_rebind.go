// Added to libtailscale (package main of the c-archive) by
// native/ios/build-tailscalekit.sh before it builds TailscaleKit.framework.
//
// iOS suspends the app that embeds this node and may take its sockets while
// it sleeps. On iOS the node never finds out by itself: the check other
// systems make (netmon looking at the clock for a jump) is switched off on
// mobile. Until something tells it, everything dialed through it hangs: Faro
// on the iPhone looked stuck after coming back from the background until it
// was closed and opened again. FaroTsnetWoke lets the app say «I am back»:
// the node binds its sockets again and looks for its paths anew, at once.
//
// After a suspension or network switch (`slept` not 0), three traps in
// magicsock + wireguard-go + gvisor otherwise cause 5.4 s – 7.6 s stalls:
//
//  1. Unconditionally tearing down DERP (`break-derp-conns`) before probing
//     destroys a live DERP relay right when Disco needs DERP to send
//     CallMeMaybe and punch direct UDP, forcing a 300–500 ms TCP+TLS DERP
//     reconnect on every wake. Instead we rebind + restun first, probe
//     PingDisco (240 ms), preserving DERP whenever a live route answers.
//  2. Go's monotonic clock freezes while iOS suspends the process, so past
//     ~3–5 min away the Mac has expired the WireGuard session while the iPhone
//     still believes `time.Since(keypair.created) < RejectAfterTime`. In
//     wireguard-go, `MarkDevicePeerForHandshake` (`ScheduleHandshakeOnUserSend`)
//     still encrypts the FIRST outbound packet under the dead pre-sleep keypair
//     and only sends HandshakeInitiation in `keepKeyFreshSending()` right
//     behind it. If gvisor's TCP SYN is that first packet, the Mac drops the
//     SYN and gvisor stalls 1 s / 2 s on TCP SYN RTO — or 5 s on RekeyTimeout
//     if the handshake fired before Disco had a working path.
//     Warming the peer inline with `PingTSMP` (a quick initial ping to trigger
//     the handshake on the verified Disco path, followed immediately by a
//     second `PingTSMP` that rides the new session key) finishes the WireGuard
//     rekey BEFORE `FaroTsnetWoke` returns, so `FaroTsnetDialTimeout`'s first
//     TCP SYN succeeds on try 1 in milliseconds.
//  3. `tailscale_dial` uses `context.Background()`, leaving stalled dials
//     alive across retries until they connect late as orphaned sockets (`whois:
//     context canceled` on the Mac). `FaroTsnetDialTimeout` bounds each dial.

package main

// #include <errno.h>
import "C"

import (
	"context"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func pingOK(pr *ipnstate.PingResult, err error) bool {
	return err == nil && pr != nil && pr.Err == ""
}

// warmPeerTSMP sends a TSMP ping after MarkDevicePeerForHandshake: the first
// packet triggers WireGuard's HandshakeInitiation (and already answers when
// the pre-sleep keypair is still valid on the Mac); if the pre-sleep keypair
// expired on the Mac, the follow-up TSMP ping rides the freshly established
// session key as soon as the 1-RTT Noise handshake completes.
func warmPeerTSMP(ctx context.Context, lc *local.Client, ip netip.Addr) bool {
	budgets := []time.Duration{75 * time.Millisecond, 150 * time.Millisecond, 220 * time.Millisecond}
	for i, d := range budgets {
		if i > 0 {
			if !wakeDelay(ctx, 20*time.Millisecond) {
				return false
			}
		}
		pctx, cancel := context.WithTimeout(ctx, d)
		pr, err := lc.Ping(pctx, ip, tailcfg.PingTSMP)
		cancel()
		if pingOK(pr, err) {
			return true
		}
	}
	return false
}

// Release the virtual interface reader before tsnet.Close waits for gVisor's
// packet injection workers. Those workers can be parked on a full tunnel queue
// after iOS suspension. The owner calls this only once a node is being retired.
//
//export FaroTsnetPrepareForClose
func FaroTsnetPrepareForClose(sd C.int) {
	s := getServer(sd)
	if s == nil {
		return
	}
	sys := s.s.Sys()
	if sys == nil {
		return
	}
	if tun, ok := sys.Tun.GetOK(); ok {
		_ = tun.Close()
	}
}

// Refresh the control session on the existing node after a verified application-level
// outage. Empty Start options reuse the current profile, node key, control URL and
// preferences. A local API request is bounded and cannot initiate interactive login.
// The old engine, its sockets and its state directory never change ownership.
//
//export FaroTsnetRefreshControl
func FaroTsnetRefreshControl(sd C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	lc, err := s.s.LocalClient()
	if err != nil {
		return C.EIO
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
	defer cancel()
	st, err := lc.StatusWithoutPeers(ctx)
	if err != nil || st.BackendState != ipn.Running.String() {
		return C.EAGAIN
	}
	if err := lc.Start(ctx, ipn.Options{}); err != nil {
		return C.EIO
	}
	return 0
}

//export FaroTsnetWoke
func FaroTsnetWoke(sd C.int, slept C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	lc, err := s.s.LocalClient()
	if err != nil {
		return s.recErr(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if slept != 0 {
		if mon, ok := s.s.Sys().NetMon.GetOK(); ok {
			mon.Poll()
		}
	}
	for _, action := range []string{"rebind", "restun"} {
		if err := lc.DebugAction(ctx, action); err != nil {
			return s.recErr(err)
		}
	}
	if slept == 0 {
		return 0
	}
	st, err := lc.Status(ctx)
	if err != nil {
		return s.recErr(err)
	}
	state, preferred := wakeState(sd, s)
	if state == nil {
		return C.EBADF
	}
	peers, complete := wakeCandidates(st, preferred)
	if len(peers) == 0 {
		return 0
	}
	eng, hasEngine := s.s.Sys().Engine.GetOK()
	ops := wakeOps{
		disco: func(dctx context.Context, t wakeTarget) bool {
			pr, err := lc.Ping(dctx, t.ip, tailcfg.PingDisco)
			return pingOK(pr, err)
		},
		warm: func(ctx context.Context, t wakeTarget) bool {
			if hasEngine {
				eng.MarkDevicePeerForHandshake(t.nodeKey)
			}
			return warmPeerTSMP(ctx, lc, t.ip)
		},
		reset: func(bctx context.Context) {
			_ = lc.DebugAction(bctx, "break-derp-conns")
			_ = lc.DebugAction(bctx, "restun")
		},
	}
	state.recover(ctx, peers, preferred, complete, ops)
	return 0
}

const wakePeerLimit = 8

type wakeTarget struct {
	nodeKey   key.NodePublic
	ip        netip.Addr
	online    bool
	handshake time.Time
}

type wakeOps struct {
	disco func(context.Context, wakeTarget) bool
	warm  func(context.Context, wakeTarget) bool
	reset func(context.Context)
}

type wakeNode struct {
	peer             netip.Addr // protected by libtailscale's servers.mu
	wave             singleflight.Group
	cancelBackground context.CancelFunc // owned by the active wave
}

// Each native handle has its own last successful application dial. A late dial from a
// stopped node cannot record a destination on its replacement. Never store it on disk.
var wakeNodes = map[C.int]*wakeNode{}

func wakeState(sd C.int, s *server) (*wakeNode, netip.Addr) {
	servers.mu.Lock()
	defer servers.mu.Unlock()
	if servers.m[sd] != s {
		return nil, netip.Addr{}
	}
	for handle := range wakeNodes {
		if servers.m[handle] == nil {
			delete(wakeNodes, handle)
		}
	}
	n := wakeNodes[sd]
	if n == nil {
		n = &wakeNode{}
		wakeNodes[sd] = n
	}
	return n, n.peer
}

func rememberWakePeer(sd C.int, s *server, addr net.Addr) {
	if addr == nil {
		return
	}
	ip, err := netip.ParseAddrPort(addr.String())
	if err != nil {
		return
	}
	state, _ := wakeState(sd, s)
	if state == nil {
		return
	}
	servers.mu.Lock()
	defer servers.mu.Unlock()
	if servers.m[sd] == s {
		state.peer = ip.Addr().Unmap()
	}
}

// The actual destination can use IPv6 even when status lists IPv4 first. The last
// successful TCP destination is a hint, never evidence that some other peer is down.
func wakeCandidates(st *ipnstate.Status, preferred netip.Addr) ([]wakeTarget, bool) {
	var peers []wakeTarget
	for k, p := range st.Peer {
		if p == nil || len(p.TailscaleIPs) == 0 {
			continue
		}
		t := wakeTarget{nodeKey: k, ip: p.TailscaleIPs[0], online: p.Online, handshake: p.LastHandshake}
		if preferred.IsValid() && slices.Contains(p.TailscaleIPs, preferred) {
			t.ip = preferred
			peers = append(peers, t)
			continue
		}
		if p.LastHandshake.IsZero() {
			continue
		}
		peers = append(peers, t)
	}
	slices.SortFunc(peers, func(a, b wakeTarget) int {
		if (a.ip == preferred) != (b.ip == preferred) {
			if a.ip == preferred {
				return -1
			}
			return 1
		}
		if a.online != b.online {
			if a.online {
				return -1
			}
			return 1
		}
		if d := b.handshake.Compare(a.handshake); d != 0 {
			return d
		}
		return a.ip.Compare(b.ip)
	})
	return peers[:min(len(peers), wakePeerLimit)], len(peers) <= wakePeerLimit
}

func wakeDelay(ctx context.Context, delay time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(delay):
		return true
	}
}

// Probe the same relay generation concurrently. A confirmed preferred destination
// can proceed immediately, without waiting for an unrelated offline machine.
func probeWakePeers(ctx context.Context, peers []wakeTarget, preferred netip.Addr, budget time.Duration, ping func(context.Context, wakeTarget) bool) []wakeTarget {
	round, stop := context.WithTimeout(ctx, budget)
	defer stop()
	type result struct {
		peer wakeTarget
		ok   bool
	}
	ch := make(chan result, len(peers))
	for _, peer := range peers {
		go func() { ch <- result{peer, ping(round, peer)} }()
	}
	var up []wakeTarget
	for range peers {
		var r result
		select {
		case r = <-ch:
		case <-round.Done():
			// If the timer and a buffered answer are ready together Go can select either.
			// Drain completed probes before drawing any node-wide conclusion.
			select {
			case r = <-ch:
			default:
				return up
			}
		}
		if r.ok {
			if r.peer.ip == preferred {
				return []wakeTarget{r.peer}
			}
			up = append(up, r.peer)
		}
	}
	return up
}

func forWakePeers(peers []wakeTarget, f func(wakeTarget)) {
	var wg sync.WaitGroup
	for _, peer := range peers {
		wg.Go(func() { f(peer) })
	}
	wg.Wait()
}

func (n *wakeNode) recover(ctx context.Context, peers []wakeTarget, preferred netip.Addr, complete bool, ops wakeOps) {
	// Wakes can overlap at the C boundary when Swift stopped waiting for an old one.
	// Share the decision about the global relay. Later waves replace old background probes.
	done := n.wave.DoChan("wake", func() (any, error) {
		if n.cancelBackground != nil {
			n.cancelBackground()
		}
		bg, cancelBackground := context.WithTimeout(context.Background(), 950*time.Millisecond+2500*time.Millisecond)
		n.cancelBackground = cancelBackground
		recoverWakePaths(ctx, bg, peers, preferred, complete, ops)
		return nil, nil
	})
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func recoverWakePaths(ctx, bg context.Context, peers []wakeTarget, preferred netip.Addr, complete bool, ops wakeOps) {
	inline, cancel := context.WithTimeout(ctx, 950*time.Millisecond)
	defer cancel()
	up := probeWakePeers(inline, peers, preferred, 240*time.Millisecond, ops.disco)
	if inline.Err() != nil {
		return
	}
	if len(up) == 0 && complete {
		bctx, bcancel := context.WithTimeout(inline, 500*time.Millisecond)
		ops.reset(bctx)
		bcancel()
	}
	targets := up
	if len(up) == 0 {
		targets = peers
	}
	primaryMissing := preferred.IsValid() && peers[0].ip == preferred && !slices.ContainsFunc(up, func(t wakeTarget) bool { return t.ip == preferred })
	if primaryMissing {
		targets = []wakeTarget{peers[0]}
	}
	forWakePeers(targets, func(t wakeTarget) {
		verified := slices.ContainsFunc(up, func(p wakeTarget) bool { return p.ip == t.ip })
		try := func(budget context.Context, delay time.Duration) bool {
			for !verified && budget.Err() == nil {
				pctx, pcancel := context.WithTimeout(budget, 200*time.Millisecond)
				verified = ops.disco(pctx, t)
				pcancel()
				if !verified && !wakeDelay(budget, delay) {
					return false
				}
			}
			return verified && budget.Err() == nil && ops.warm(budget, t)
		}
		if !try(inline, 35*time.Millisecond) && bg.Err() == nil {
			go func() {
				budget, stop := context.WithTimeout(bg, 2500*time.Millisecond)
				defer stop()
				try(budget, 50*time.Millisecond)
			}()
		}
	})
}

//export FaroTsnetDialTimeout
func FaroTsnetDialTimeout(sd C.int, network, addr *C.char, timeoutMs C.int, connOut *C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	ms := time.Duration(timeoutMs) * time.Millisecond
	if ms <= 0 {
		ms = 4000 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(context.Background(), ms)
	defer cancel()
	netConn, err := s.s.Dial(ctx, C.GoString(network), C.GoString(addr))
	if err != nil {
		return s.recErr(err)
	}
	s.started = true
	if err := newConn(s, netConn, connOut); err != nil {
		_ = netConn.Close()
		return s.recErr(err)
	}
	rememberWakePeer(sd, s, netConn.RemoteAddr())
	return 0
}

//export FaroTsnetPoll
func FaroTsnetPoll(sd C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	sys := s.s.Sys()
	if sys == nil {
		return 0
	}
	if mon, ok := sys.NetMon.GetOK(); ok {
		mon.Poll()
	}
	return 0
}
